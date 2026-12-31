import { execFile } from "node:child_process";
import { createHash, randomBytes, verify as cryptoVerify } from "node:crypto";
import { constants as fsConstants, createWriteStream, existsSync, realpathSync, renameSync } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { buildTrustForApp, failedPrecondition, forbidden, invalidArgument, isVortexError, unavailable,
  type BuildTrust, type NetworkEgressEndpoint } from "@hikoo-core/ai-law-contracts";
import { isLiteralLoopbackHost, resolveHikooHome } from "@hikoo-core/ai-scroll-spec";
import { DEFAULT_PLATFORM_ORIGIN } from "@hikoo-core/ai-throne-runtime";
import { isOfficialReleaseKey, readBundledReleaseKey, redactLogText, resolveOuterMacAppBundlePath } from "@hikoo-core/ai-tide-core";
import { egressRequestOptions, openProxyConnection, systemProxyFor } from "@hikoo-core/ai-tide-core/net";
import { waitForProcessExit } from "./autostart.js";
import { isPermissionError, readMacosBundleIdentifier } from "./macos-app-location.js";
import { logShell } from "./watchdog.js";

const execFileAsync = promisify(execFile);
type NativeUpdateCommand = (file: string, args: string[], options: { timeout: number }) =>
  Promise<{ stdout: string; stderr: string }>;

export const UPDATE_CHANGED_EVENT = "shell.update.changed";

export type UpdateChannel = "stable" | "beta";
export type UpdateCheckStatus =
  | "idle"
  | "checking"
  | "up-to-date"
  | "update-available"
  | "update-required"
  | "unavailable"
  | "error";
export type UpdateDownloadState = "idle" | "downloading" | "verified" | "error";
export type LinuxInstallFormat = "tar.gz" | "deb" | "appimage";

export interface LatestReleaseInfo {
  id: string;
  appCode: string;
  channel: UpdateChannel;
  version: string;
  os: string;
  arch: string;
  downloadUrl: string;
  githubReleaseUrl?: string;
  sha256: string;
  signature?: string;
  fileSize?: number;
  minSupportedVersion?: string;
  notesMd?: string;
  publishedAt?: string;
  apiVersion?: string;
}

export interface DesktopUpdateState {
  buildTrust?: BuildTrust;
  currentVersion: string;
  appCode: string;
  channel: UpdateChannel;
  os: string;
  arch: string;
  origin: string;
  downloadPageUrl: string;
  status: UpdateCheckStatus;
  latest?: LatestReleaseInfo;
  installFormat?: LinuxInstallFormat;
  availableFormat?: LinuxInstallFormat;
  manualChannelUpgradeOnly?: boolean;
  minSupportedVersion?: string;
  checkedAt?: string;
  error?: string;
  downloadState: UpdateDownloadState;
  downloadedBytes: number;
  totalBytes: number;
  downloadedPath?: string;
  verifiedSha256?: string;
  downloadError?: string;
  installState?: "idle" | "installing" | "error";
  installError?: string;
  canAutoInstall?: boolean;
}

type DesktopInstallResult = { started: true; mode: "auto-install" | "installer"; path: string };
type ActiveDownload = { id: number; target: LatestReleaseInfo; abort: AbortController; promise: Promise<DesktopUpdateState> };

export interface DesktopUpdateServiceOptions {
  buildTrust?: BuildTrust;
  currentVersion: string;
  standalonePlugin?: string;
  origin?: string;
  channel?: UpdateChannel;
  platform?: NodeJS.Platform;
  linuxInstallFormat?: LinuxInstallFormat;
  arch?: string;
  downloadsDir: string;
  /** Optional path to the persistent anonymous random client key file (defaults to `~/.hikoo/local/client-key`). */
  clientKeyPath?: string;
  allowLoopbackHttp?: boolean;
  egressEndpoint?: () => Promise<NetworkEgressEndpoint | undefined>;
  /** Optional Ed25519 SPKI PEM public key used to verify release metadata signatures independently of the API host. */
  releasePublicKeyPem?: string;
  /** Require a valid Ed25519 release signature before accepting a downloaded update. */
  requireSignature?: boolean;
  /** Optional OS native code-signature verifier (defaults to platform verifier when verifyNativeSignature is true). */
  verifyOsSignature?: (filePath: string, platform: NodeJS.Platform, allowUnsignedWindows: boolean) => Promise<void>;
  /** When true, runs native OS code-signature verification (codesign/spctl on macOS, Authenticode on Windows). */
  verifyNativeSignature?: boolean;
  /** A Windows build shipped with Authenticode only accepts Authenticode updates. */
  requireWindowsAuthenticode?: boolean;
  onChange?: (state: DesktopUpdateState) => void;
  openPath?: (filePath: string) => Promise<string>;
  showItemInFolder?: (filePath: string) => void;
  /** Return false when the verified package requires the system installer. */
  installAndRestart?: (filePath: string, release: LatestReleaseInfo) => Promise<boolean | void>;
  quitForInstaller?: () => void | Promise<void>;
}

const PLUGIN_TO_APP_CODE: Record<string, string> = {
  "hikoo.as-ai-has-written": "sub-as-ai-has-written",
  "hikoo.gate-of-ai": "sub-gateway",
  "hikoo.hand-of-ai": "sub-skill-mcp",
  "hikoo.path-of-ai": "sub-identity",
  "hikoo.echoes-of-ai": "sub-session",
  "hikoo.library-of-ai": "sub-workspace",
};

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function detectLinuxInstallFormat({ execPath, env, isPackaged, bundleId = "com.hikoohq.desktop" }: {
  execPath: string; env: NodeJS.ProcessEnv; isPackaged: boolean; bundleId?: string;
}): LinuxInstallFormat | undefined {
  if (env.APPIMAGE?.trim()) return "appimage";
  const canonical = (path: string) => {
    try { return realpathSync(path); } catch { return path; }
  };
  const executable = canonical(execPath);
  const appDir = dirname(executable);
  const installDir = dirname(appDir);
  const dataHome = canonical(env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME : join(env.HOME || homedir(), ".local", "share"));
  if (basename(appDir) === "app" && (dirname(installDir) === join(dataHome, "hikoo") ||
      installDir === join(dataHome, bundleId) || existsSync(join(installDir, "install.sh")))) {
    return "tar.gz";
  }
  if (isPackaged && (executable.startsWith("/opt/") || executable.startsWith("/usr/"))) return "deb";
}
const SHA256_RE = /^[0-9a-f]{64}$/i;
const CLIENT_KEY_RE = /^[0-9a-f]{64}$/;
const CLIENT_KEY_MAX_BYTES = 256;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap
const MAX_REDIRECTS = 5;

export function defaultClientKeyPath(hikooHome?: string): string {
  return join(resolveHikooHome(hikooHome), "local", "client-key");
}

/**
 * Loads or generates a persistent 32-byte random hex anonymous client key (0600, atomic write, zero hardware info).
 * Corrupt, truncated, or non-regular files are transparently healed with a freshly generated key.
 */
export async function loadOrCreateClientKey(filePath: string): Promise<string> {
  try {
    const st = await lstat(filePath);
    if (st.isFile() && st.size <= CLIENT_KEY_MAX_BYTES) {
      const normalized = (await readFile(filePath, "utf8")).trim().toLowerCase();
      if (CLIENT_KEY_RE.test(normalized)) {
        if (process.platform !== "win32" && (st.mode & 0o777) !== 0o600) {
          await chmod(filePath, 0o600).catch(() => {});
        }
        return normalized;
      }
    }
  } catch {
    // Missing, unreadable, or invalid key file; regenerate and atomically persist below.
  }

  const key = randomBytes(32).toString("hex");
  const dir = dirname(filePath);
  let tmpPath: string | undefined;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    tmpPath = join(dir, `.client-key.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    await writeFile(tmpPath, `${key}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
    tmpPath = undefined;
  } catch {
    if (tmpPath) await rm(tmpPath, { force: true }).catch(() => {});
  }
  return key;
}

export function mapAppCode(standalonePlugin?: string): string {
  const key = standalonePlugin?.trim();
  return (key && PLUGIN_TO_APP_CODE[key]) || "desktop-main";
}

// Developer ID Application on the Hikoo team. A displayed TeamIdentifier alone does not verify the bundle.
const macReleaseRequirement = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and ' +
  'certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "6ZXW7D33SG"';

export async function resolveDesktopRelease(resources: string | undefined, standalonePlugin?: string,
  platform: NodeJS.Platform = process.platform, run: NativeUpdateCommand = execFileAsync) {
  const appCode = mapAppCode(standalonePlugin);
  const key = resources ? await readBundledReleaseKey(resources) : undefined;
  let reason: BuildTrust["reason"] = !key ? "unpackaged" : key.ephemeral ? "ephemeral-key" :
    !key.pem ? "missing-key" : isOfficialReleaseKey(key.pem) ? "official" : "third-party-key";
  if (reason === "official" && platform === "darwin" && resources) {
    const bundle = resolveOuterMacAppBundlePath(resources);
    try {
      if (!bundle) throw Error("Missing macOS application bundle");
      await run("/usr/bin/codesign", ["--verify", "--strict", "-R=" + macReleaseRequirement, bundle], { timeout: 30_000 });
    } catch {
      reason = "macos-signature-untrusted";
    }
  }
  return { buildTrust: buildTrustForApp(appCode, reason), releasePublicKeyPem: key?.pem };
}

export function mapReleasePlatform(platform: NodeJS.Platform = process.platform): "macos" | "windows" | "linux" {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export function mapReleaseArch(arch: string = process.arch): "arm64" | "x64" {
  return arch === "arm64" ? "arm64" : "x64";
}

export function isValidFullSemver(raw: string): boolean {
  const trimmed = raw.trim().replace(/^v/, "");
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return false;
  if (m[4]) {
    for (const id of m[4].split(".")) {
      if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) return false;
    }
  }
  return true;
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const aMatch = SEMVER_RE.exec(aRaw.trim().replace(/^v/, ""));
  const bMatch = SEMVER_RE.exec(bRaw.trim().replace(/^v/, ""));
  if (!aMatch || !bMatch) throw invalidArgument("Expected valid SemVer strings for comparison.");
  const compareDigits = (a: string, b: string) =>
    a === b ? 0 : (a.length === b.length ? a < b : a.length < b.length) ? -1 : 1;
  for (let i = 1; i <= 3; i++) {
    const diff = compareDigits(aMatch[i], bMatch[i]);
    if (diff !== 0) return diff;
  }
  const aPre = aMatch[4];
  const bPre = bMatch[4];
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;
  const aParts = aPre.split(".");
  const bParts = bPre.split(".");
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ap = aParts[i]!;
    const bp = bParts[i]!;
    if (ap === bp) continue;
    const aNum = /^\d+$/.test(ap);
    const bNum = /^\d+$/.test(bp);
    if (aNum && bNum) return compareDigits(ap, bp);
    if (aNum) return -1;
    if (bNum) return 1;
    return ap < bp ? -1 : 1;
  }
  return 0;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
}

function normalizeOrigin(raw: string | undefined, allowLoopback: boolean): { origin: string; allowLoopbackHttp: boolean } {
  const candidate = (raw?.trim() || DEFAULT_PLATFORM_ORIGIN).replace(/\/+$/, "");
  const url = new URL(candidate);
  const loopback = isLoopback(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback && allowLoopback)) {
    throw invalidArgument("Update origin must use HTTPS (or loopback HTTP in test mode).");
  }
  if (url.username || url.password) throw invalidArgument("Update origin must not embed credentials.");
  return { origin: url.origin, allowLoopbackHttp: url.protocol === "http:" && loopback };
}

function validateReleaseUrl(raw: string, allowLoopbackHttp: boolean): URL {
  const url = new URL(raw);
  if (url.username || url.password) throw failedPrecondition("Release download URL must not contain credentials.");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && allowLoopbackHttp && isLoopback(url.hostname)) return url;
  throw failedPrecondition("Release download URL must use HTTPS.");
}

function linuxFormat(value: unknown): LinuxInstallFormat | undefined {
  const normalized = typeof value === "string" ? value.toLowerCase() : undefined;
  if (normalized === "tar.gz" || normalized === "appimage" || normalized === "deb") return normalized;
}

function readReleaseArtifact(raw: Record<string, unknown>, allowLoopback: boolean) {
  const downloadUrl = typeof raw.download_url === "string" ? raw.download_url.trim() : "";
  const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim().toLowerCase() : "";
  if (!downloadUrl || !SHA256_RE.test(sha256)) return;
  const url = validateReleaseUrl(downloadUrl, allowLoopback);
  const format = linuxFormat(/\.(tar\.gz|deb|appimage)$/i.exec(url.pathname)?.[1]) ?? linuxFormat(raw.format);
  return {
    format, downloadUrl: url.toString(), sha256,
    ...(typeof raw.signature === "string" && raw.signature.trim() ? { signature: raw.signature.trim() } : {}),
    ...(typeof raw.file_size === "number" && raw.file_size > 0 ? { fileSize: raw.file_size } : {}),
  };
}

function safeDownloadFilename(url: URL, version: string, osName: string, arch: string, format?: LinuxInstallFormat): string {
  const rawName = basename(decodeURIComponent(url.pathname || "")).replace(/[^A-Za-z0-9._-]/g, "_");
  if (rawName && rawName !== "." && rawName !== ".." && rawName.length <= 160 &&
      (format ? rawName.toLowerCase().endsWith(`.${format}`) : /\.[A-Za-z0-9]+$/.test(rawName))) {
    return rawName;
  }
  const ext = osName === "macos" ? "dmg" : osName === "windows" ? "exe" : format === "appimage" ? "AppImage" : format ?? "tar.gz";
  return `Hikoo-${version}-${osName}-${arch}.${ext}`;
}

function isChannelCompatible(selectedChannel: UpdateChannel, releaseChannel: UpdateChannel): boolean {
  return selectedChannel === releaseChannel || (selectedChannel === "beta" && releaseChannel === "stable");
}

function isSameRelease(a: LatestReleaseInfo | undefined, b: LatestReleaseInfo): boolean {
  return a !== undefined && a.version === b.version && a.channel === b.channel && a.sha256.toLowerCase() === b.sha256.toLowerCase();
}

function logUpdateFailure(stage: "check" | "download" | "verify" | "install", error: unknown, status?: number): void {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = isVortexError(error) ? error.details : undefined;
  const detailCode = detail?.code ?? code;
  const httpStatus = status ?? detail?.status;
  const message = redactLogText((error instanceof Error ? error.message : String(error))
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi, "[URL]"))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").slice(0, 240);
  const diagnostics = [typeof httpStatus === "number" && "http=" + httpStatus,
    typeof detailCode === "string" && /^[A-Z0-9_]+$/.test(detailCode) && "code=" + detailCode].filter(Boolean).join(" ");
  logShell(stage === "install" ? "error" : "warn", ["Update " + stage + " failed", diagnostics, message].filter(Boolean).join(" "));
}

async function requestUpdate(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  timeoutMessage: string,
  signal: AbortSignal,
  endpoint?: DesktopUpdateServiceOptions["egressEndpoint"],
): Promise<IncomingMessage> {
  signal.throwIfAborted();
  const loopback = isLiteralLoopbackHost(url.hostname);
  const route = loopback ? undefined : await endpoint?.().catch(error => {
    const detail = isVortexError(error) ? error.details?.code : undefined;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (detail === "DAEMON_STOPPED" || detail === "DAEMON_STOPPING" || detail === "DAEMON_START_FAILED" ||
        code === "ECONNREFUSED" || code === "ECONNRESET" || (code === "UNAVAILABLE" &&
        /^(?:Client closed|Connection closed|JSON-RPC peer is closed)\.$/.test((error as Error).message))) return undefined;
    throw error;
  });
  const proxy = (loopback || route?.mode === "direct") ? undefined
    : route ? { mode: "custom" as const, url: route.url } : await systemProxyFor(url);
  const socket = proxy?.url ? (await openProxyConnection(url, proxy, timeoutMs, signal)).socket : undefined;
  const client = url.protocol === "https:" ? httpsRequest : httpRequest;
  try {
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const req = client(url, {
        ...egressRequestOptions(url, socket, headers),
        method: "GET", timeout: timeoutMs, rejectUnauthorized: true, signal,
      }, resolve);
      req.once("timeout", () => req.destroy(unavailable(timeoutMessage)));
      req.once("error", reject);
      req.end();
    });
  } catch (error) {
    socket?.destroy();
    throw error;
  }
}

async function fetchJson(url: URL, headers: Record<string, string>, signal: AbortSignal, endpoint?: DesktopUpdateServiceOptions["egressEndpoint"]) {
  const res = await requestUpdate(url, { Accept: "application/json", ...headers }, 15_000, "Checking for updates timed out.", signal, endpoint);
  if (res.statusCode === 404) {
    res.destroy();
    return { status: 404, body: null, headers: res.headers };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_METADATA_BYTES) {
      res.destroy();
      throw unavailable("Update metadata response exceeded size limit.");
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  let body: unknown = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { status: res.statusCode ?? 0, body, headers: res.headers };
}

async function openStreamWithRedirects(
  url: URL,
  allowLoopbackHttp: boolean,
  headers: Record<string, string>,
  signal: AbortSignal,
  endpoint?: DesktopUpdateServiceOptions["egressEndpoint"],
  sameOrigin?: { origin: string; headers: Record<string, string> },
): Promise<IncomingMessage> {
  let crossedOrigin = Boolean(sameOrigin && url.origin !== sameOrigin.origin);
  for (let redirects = 0; ; redirects++) {
    const hopHeaders = sameOrigin && !crossedOrigin && url.origin === sameOrigin.origin
      ? { ...headers, ...sameOrigin.headers }
      : headers;
    const res = await requestUpdate(url, hopHeaders, 30_000, "Update download timed out.", signal, endpoint);
    const code = res.statusCode ?? 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume();
      if (redirects >= MAX_REDIRECTS) throw unavailable("Too many redirects while downloading update.");
      url = validateReleaseUrl(new URL(res.headers.location, url).toString(), allowLoopbackHttp);
      if (sameOrigin && url.origin !== sameOrigin.origin) crossedOrigin = true;
    } else {
      if (code === 200) return res;
      res.resume();
      throw unavailable(`Update download returned HTTP ${code}.`, { status: code });
    }
  }
}

export function buildReleaseSignaturePayload(
  release: Pick<LatestReleaseInfo, "appCode" | "channel" | "version" | "os" | "arch">,
  sha256Hex: string,
): Buffer {
  return Buffer.from(
    `hikoo-release-v1\n${release.appCode}\n${release.channel}\n${release.version}\n${release.os}\n${release.arch}\n${sha256Hex.toLowerCase()}\n`,
    "utf8",
  );
}

export function verifyReleaseEd25519Signature(
  release: Pick<LatestReleaseInfo, "appCode" | "channel" | "version" | "os" | "arch" | "signature">,
  actualSha256: string,
  publicKeyPem: string,
): boolean {
  const sig = release.signature?.trim();
  if (!sig || !publicKeyPem.trim()) return false;
  try {
    const payload = buildReleaseSignaturePayload(release, actualSha256);
    const sigBuf = Buffer.from(sig, "base64");
    if (sigBuf.length === 0) return false;
    return cryptoVerify(null, payload, publicKeyPem, sigBuf);
  } catch {
    return false;
  }
}

export async function verifyNativeInstallerSignature(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  allowUnsignedWindows = false,
  run: NativeUpdateCommand = execFileAsync,
): Promise<void> {
  if (platform === "darwin") {
    if (filePath.toLowerCase().endsWith(".dmg")) {
      await run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "-v", filePath], { timeout: 30_000 });
      return;
    }
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", filePath], { timeout: 30_000 });
    return;
  }
  if (platform === "win32") {
    const escaped = filePath.replace(/'/g, "''");
    const { stdout } = await run(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-AuthenticodeSignature -LiteralPath '${escaped}' -ErrorAction Stop).Status`],
      { timeout: 30_000 },
    );
    const status = stdout.trim();
    if (status !== "Valid" && !(status === "NotSigned" && allowUnsignedWindows)) {
      throw new Error(`Windows Authenticode signature status is "${status || "Unknown"}"`);
    }
  }
}

export async function verifyMacosUpdateBundle(
  bundlePath: string, bundleId: string, expectedVersion: string, run: NativeUpdateCommand = execFileAsync,
): Promise<string> {
  const { stdout } = await run(
    "/usr/bin/plutil", ["-convert", "json", "-o", "-", join(bundlePath, "Contents", "Info.plist")], { timeout: 5_000 },
  );
  const { CFBundleIdentifier: id, CFBundleExecutable: executable, CFBundleShortVersionString: version } = JSON.parse(stdout);
  if (id !== bundleId || typeof executable !== "string" || !executable || executable !== basename(executable) ||
      executable === "." || executable === ".." || typeof version !== "string" || !isValidFullSemver(version) ||
      compareSemver(version, expectedVersion) !== 0) {
    throw failedPrecondition("更新应用的标识、版本或可执行文件与发行信息不符。");
  }

  const { stdout: ruleOutput, stderr } = await run(
    "/usr/bin/codesign", ["--display", "-r-", String(process.pid)], { timeout: 10_000 },
  );
  const requirement = /^designated\s*=>\s*(.+)$/m.exec(ruleOutput + "\n" + stderr)?.[1];
  if (!requirement) throw failedPrecondition("无法确认当前应用的代码签名身份。");
  await run("/usr/bin/codesign", [
    "--verify", "--deep", "--strict", "--test-requirement", "=" + requirement, bundlePath,
  ], { timeout: 30_000 });
  const execPath = join(bundlePath, "Contents", "MacOS", executable);
  if (await realpath(execPath) !== execPath) throw failedPrecondition("更新应用的可执行文件路径无效。");
  await access(execPath, fsConstants.X_OK);
  return execPath;
}

async function exchangeAppBundles(current: string, staged: string, run: NativeUpdateCommand): Promise<void> {
  // renamex_np with RENAME_SWAP exchanges populated directories in one filesystem operation.
  await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
    function run(paths) {
      ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
      if ($.renamex_np(paths[0], paths[1], 2) !== 0) throw Error("Application bundle exchange failed");
    }`, current, staged], { timeout: 10_000 });
}

export async function sweepMacosUpdateStaging(currentBundle: string): Promise<void> {
  const target = await realpath(currentBundle);
  const parent = dirname(target);
  const entries = await readdir(parent, { withFileTypes: true });
  await Promise.all(entries.map(async entry => {
    const pid = Number(/^\.hikoo-update-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name)?.[1]);
    if (!entry.isDirectory() || !pid || pid === process.pid) return;
    const staging = join(parent, entry.name);
    // The new instance can start while the previous one is still handing off.
    if (!await waitForProcessExit(pid)) return;
    const installed = await access(join(staging, basename(target) + ".installed")).then(() => true, () => false);
    if (installed) await rm(staging, { recursive: true, force: true });
  }));
}

export async function installMacosDmgUpdate(
  installer: string, currentBundle: string, bundleId: string, version: string, relaunch: (bundle: string) => Promise<void>,
  run: NativeUpdateCommand = execFileAsync,
): Promise<boolean> {
  if (!installer.toLowerCase().endsWith(".dmg")) return false;
  const target = await realpath(currentBundle);
  const staging = await mkdtemp(join(dirname(target), `.hikoo-update-${process.pid}-`)).catch((error: unknown) => {
    if (!isPermissionError(error)) throw error;
  });
  if (!staging) return false;
  let preserveBackup = false;
  try {
    const stagedBundle = join(staging, basename(target));
    const mount = await mkdtemp(join(tmpdir(), "hikoo-update-"));
    let attached = false;
    try {
      await run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, installer], { timeout: 60_000 });
      attached = true;
      const candidates = (await readdir(mount, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && entry.name.endsWith(".app"))
        .map(entry => join(mount, entry.name));
      const matching = (await Promise.all(candidates.map(async path => ({ path, id: await readMacosBundleIdentifier(path) }))))
        .filter(candidate => candidate.id === bundleId);
      if (matching.length !== 1) throw failedPrecondition("安装包内找不到唯一匹配的 Hikoo 应用。");
      await run("/usr/bin/ditto", [matching[0].path, stagedBundle], { timeout: 120_000 });
      await verifyMacosUpdateBundle(stagedBundle, bundleId, version, run);
    } finally {
      try {
        if (attached) {
          await run("/usr/bin/hdiutil", ["detach", mount], { timeout: 30_000 })
            .catch(() => run("/usr/bin/hdiutil", ["detach", mount, "-force"], { timeout: 30_000 }));
        }
      } finally {
        await rmdir(mount).catch(() => {});
      }
    }
    await exchangeAppBundles(target, stagedBundle, run);
    preserveBackup = true;
    try {
      await relaunch(target);
    } catch (error) {
      try {
        await exchangeAppBundles(target, stagedBundle, run);
        preserveBackup = false;
      } catch {
        throw unavailable("新版未能启动，原应用已保留在安装目录的备份中。");
      }
      throw error;
    }
    await writeFile(join(staging, basename(target) + ".installed"), "").catch(() => {});
    return true;
  } finally {
    if (!preserveBackup) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

export class DesktopUpdateService {
  readonly updatesBlocked: boolean;
  private readonly allowLoopbackHttp: boolean;
  private readonly downloadsDir: string;
  private readonly clientKeyPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly egressEndpoint?: DesktopUpdateServiceOptions["egressEndpoint"];
  private readonly releasePublicKeyPem?: string;
  private readonly requireSignature: boolean;
  private readonly requireWindowsAuthenticode: boolean;
  private readonly verifyOsSignatureFn?: DesktopUpdateServiceOptions["verifyOsSignature"];
  private readonly onChange?: (state: DesktopUpdateState) => void;
  private readonly openPathFn?: (filePath: string) => Promise<string>;
  private readonly showItemInFolderFn?: (filePath: string) => void;
  private readonly installAndRestartFn?: DesktopUpdateServiceOptions["installAndRestart"];
  private readonly quitForInstaller?: DesktopUpdateServiceOptions["quitForInstaller"];
  private state: DesktopUpdateState;
  private verifiedRelease?: LatestReleaseInfo;
  private clientKey?: string;
  private clientKeyInFlight?: Promise<string>;
  private checkInFlight?: { abort: AbortController; promise: Promise<DesktopUpdateState> };
  private activeDownload?: ActiveDownload;
  private nextDownloadId = 0;
  private installInFlight?: Promise<DesktopInstallResult>;

  constructor(options: DesktopUpdateServiceOptions) {
    const currentVersion = options.currentVersion.trim().replace(/^v/, "");
    if (!isValidFullSemver(currentVersion)) {
      throw invalidArgument(`Invalid currentVersion "${options.currentVersion}".`);
    }
    const appCode = mapAppCode(options.standalonePlugin);
    const normalized = normalizeOrigin(options.origin, options.allowLoopbackHttp === true);
    // Only an explicitly enabled local HTTP fixture may run without a host assessment.
    const buildTrust = options.buildTrust ?? (normalized.allowLoopbackHttp ? undefined : buildTrustForApp(appCode, "unpackaged"));
    this.updatesBlocked = !!buildTrust && buildTrust.reason !== "official";
    this.allowLoopbackHttp = normalized.allowLoopbackHttp;
    this.downloadsDir = options.downloadsDir;
    this.clientKeyPath = options.clientKeyPath?.trim() || defaultClientKeyPath();
    this.platform = options.platform ?? process.platform;
    this.egressEndpoint = options.egressEndpoint;
    this.releasePublicKeyPem = options.releasePublicKeyPem?.trim() || undefined;
    this.requireSignature = Boolean(options.requireSignature || this.releasePublicKeyPem ||
      (options.verifyNativeSignature && (this.platform === "darwin" || this.platform === "linux")));
    this.requireWindowsAuthenticode = options.requireWindowsAuthenticode ?? false;
    const verifyNative = options.verifyNativeSignature || (this.platform === "win32" && this.requireWindowsAuthenticode);
    this.verifyOsSignatureFn = options.verifyOsSignature ?? (verifyNative ? verifyNativeInstallerSignature : undefined);
    this.onChange = options.onChange;
    this.openPathFn = options.openPath;
    this.showItemInFolderFn = options.showItemInFolder;
    this.installAndRestartFn = options.installAndRestart;
    this.quitForInstaller = options.quitForInstaller;
    if (options.channel !== undefined && options.channel !== "stable" && options.channel !== "beta") {
      throw invalidArgument("Update channel must be stable or beta.");
    }
    const envChannel = process.env.HIKOO_UPDATE_CHANNEL;
    const channel: UpdateChannel = options.channel ?? (envChannel === "beta" ? "beta" : "stable");
    const osName = mapReleasePlatform(options.platform);
    const arch = mapReleaseArch(options.arch);
    this.state = {
      currentVersion,
      appCode, buildTrust,
      channel,
      os: osName,
      arch,
      origin: normalized.origin,
      downloadPageUrl: `${normalized.origin}/download?channel=${channel}`,
      ...(this.platform === "linux" && options.linuxInstallFormat ? { installFormat: options.linuxInstallFormat } : {}),
      status: this.updatesBlocked ? "unavailable" : "idle",
      downloadState: "idle",
      downloadedBytes: 0,
      totalBytes: 0,
      installState: "idle",
      canAutoInstall: !this.updatesBlocked && Boolean(this.installAndRestartFn),
    };
  }

  getState(): DesktopUpdateState {
    return {
      ...this.state,
      ...(this.state.buildTrust && { buildTrust: { ...this.state.buildTrust } }),
      ...(this.state.latest ? { latest: { ...this.state.latest } } : {}),
    };
  }

  isCheckInFlight(): boolean {
    return Boolean(this.checkInFlight);
  }

  isDownloadInFlight(): boolean {
    return Boolean(this.activeDownload);
  }

  private async ensureClientKey(): Promise<string> {
    if (this.clientKey) return this.clientKey;
    if (!this.clientKeyInFlight) {
      this.clientKeyInFlight = loadOrCreateClientKey(this.clientKeyPath)
        .then((key) => {
          this.clientKey = key;
          return key;
        })
        .finally(() => {
          this.clientKeyInFlight = undefined;
        });
    }
    return this.clientKeyInFlight;
  }

  private updateState(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
    this.state = { ...this.state, ...patch };
    const snapshot = this.getState();
    this.onChange?.(snapshot);
    return snapshot;
  }

  private abortActiveDownload(): void {
    const download = this.activeDownload;
    this.activeDownload = undefined;
    download?.abort.abort();
  }

  private resetDownload(totalBytes = 0): Partial<DesktopUpdateState> {
    this.abortActiveDownload();
    this.verifiedRelease = undefined;
    return {
      downloadState: "idle", downloadedBytes: 0, totalBytes,
      downloadedPath: undefined, verifiedSha256: undefined, downloadError: undefined,
      ...(!this.installInFlight && { installState: "idle", installError: undefined }),
    };
  }

  async checkForUpdates(options?: { channel?: UpdateChannel }): Promise<DesktopUpdateState> {
    if (this.updatesBlocked || this.installInFlight) return this.getState();
    const channel = options?.channel ?? this.state.channel;
    if (channel !== "stable" && channel !== "beta") {
      throw invalidArgument("Update channel must be stable or beta.");
    }
    const channelChanged = channel !== this.state.channel;
    if (this.checkInFlight && !channelChanged) return this.checkInFlight.promise;
    this.checkInFlight?.abort.abort();
    const abort = new AbortController();
    const promise = Promise.resolve().then(() => this.runCheck(channel, abort.signal)).finally(() => {
      if (this.checkInFlight?.abort === abort) this.checkInFlight = undefined;
    });
    this.checkInFlight = { abort, promise };
    this.updateState({
      status: "checking", error: undefined,
      ...(channelChanged && {
        ...this.resetDownload(), channel,
        latest: undefined, minSupportedVersion: undefined, availableFormat: undefined, manualChannelUpgradeOnly: undefined,
        downloadPageUrl: `${this.state.origin}/download?channel=${channel}`,
      }),
    });
    return promise;
  }

  private async runCheck(requestedChannel: UpdateChannel, signal: AbortSignal): Promise<DesktopUpdateState> {
    if (signal.aborted) return this.getState();
    const url = new URL("/api/releases/latest", this.state.origin);
    url.searchParams.set("app_code", this.state.appCode);
    url.searchParams.set("channel", requestedChannel);
    url.searchParams.set("os", this.state.os);
    url.searchParams.set("arch", this.state.arch);
    url.searchParams.set("client_version", this.state.currentVersion);
    const { installFormat } = this.state;
    if (installFormat) url.searchParams.set("format", installFormat);

    try {
      const clientKey = await this.ensureClientKey();
      url.searchParams.set("client_key", clientKey);
      const headers = { "X-Hikoo-Client-Version": this.state.currentVersion, "X-Hikoo-Client-Key": clientKey };
      let queryChannel = requestedChannel;
      let res = await fetchJson(url, headers, signal, this.egressEndpoint);
      if (queryChannel === "beta" && res.status === 404) {
        queryChannel = "stable";
        url.searchParams.set("channel", queryChannel);
        res = await fetchJson(url, headers, signal, this.egressEndpoint);
      }
      signal.throwIfAborted();
      const checkedAt = new Date().toISOString();
      if (res.status === 404) {
        return this.updateState({
          ...this.resetDownload(),
          status: "unavailable",
          latest: undefined,
          availableFormat: undefined,
          manualChannelUpgradeOnly: undefined,
          minSupportedVersion: undefined,
          downloadPageUrl: `${this.state.origin}/download?channel=${requestedChannel}`,
          checkedAt,
          error: undefined,
        });
      }
      if (res.status !== 200 || !res.body || typeof res.body !== "object" || Array.isArray(res.body)) {
        logUpdateFailure("check", "Release service returned an unexpected response.", res.status);
        const msg = typeof (res.body as Record<string, unknown> | null)?.message === "string"
          ? String((res.body as Record<string, unknown>).message)
          : `Release service returned HTTP ${res.status}.`;
        return this.updateState({ status: "error", checkedAt, error: msg });
      }
      const raw = res.body as Record<string, unknown>;
      const releaseChannel = raw.channel === undefined ? "stable" : raw.channel;
      if (releaseChannel !== queryChannel) {
        logUpdateFailure("check", "Release metadata does not match the requested update channel.", res.status);
        return this.updateState({ status: "error", checkedAt, error: "Release metadata does not match the requested update channel." });
      }
      const version = typeof raw.version === "string" ? raw.version.trim() : "";
      const primary = readReleaseArtifact(raw, this.allowLoopbackHttp);
      if (!isValidFullSemver(version) || !primary) {
        logUpdateFailure("check", "Release metadata is missing the version, download URL, or digest.", res.status);
        return this.updateState({
          status: "error",
          checkedAt,
          error: "Release metadata is missing a valid version, HTTPS download URL, or SHA-256 digest.",
        });
      }
      let artifact: ReturnType<typeof readReleaseArtifact> = primary;
      if (installFormat && primary.format !== installFormat) {
        artifact = undefined;
        for (const entry of Array.isArray(raw.artifacts) ? raw.artifacts : []) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          try {
            const candidate = readReleaseArtifact(entry, this.allowLoopbackHttp);
            if (candidate?.format === installFormat) { artifact = candidate; break; }
          } catch { /* Ignore unusable alternate artifact URLs. */ }
        }
      }
      const manualChannelUpgradeOnly = artifact ? undefined : true;
      const { format: availableFormat, ...download } = artifact ?? { format: primary.format, downloadUrl: "", sha256: "" };
      let githubReleaseUrl: string | undefined;
      if (typeof raw.github_release_url === "string" && raw.github_release_url.trim()) {
        try {
          githubReleaseUrl = validateReleaseUrl(raw.github_release_url.trim(), this.allowLoopbackHttp).toString();
        } catch { /* ignore invalid optional release page link */ }
      }
      const rawMin = typeof raw.min_supported_version === "string" ? raw.min_supported_version.trim() : "";
      const headerMin = typeof res.headers["x-hikoo-min-client-version"] === "string"
        ? res.headers["x-hikoo-min-client-version"].trim()
        : "";
      let minSupportedVersion: string | undefined;
      if (isValidFullSemver(rawMin) && isValidFullSemver(headerMin)) {
        minSupportedVersion = compareSemver(rawMin, headerMin) >= 0 ? rawMin : headerMin;
      } else if (isValidFullSemver(rawMin)) {
        minSupportedVersion = rawMin;
      } else if (isValidFullSemver(headerMin)) {
        minSupportedVersion = headerMin;
      }

      const latest: LatestReleaseInfo = {
        id: typeof raw.id === "string" ? raw.id : "",
        appCode: typeof raw.app_code === "string" ? raw.app_code : this.state.appCode,
        channel: queryChannel,
        version,
        os: typeof raw.os === "string" ? raw.os : this.state.os,
        arch: typeof raw.arch === "string" ? raw.arch : this.state.arch,
        ...download,
        ...(githubReleaseUrl ? { githubReleaseUrl } : {}),
        ...(minSupportedVersion ? { minSupportedVersion } : {}),
        ...(typeof raw.notes_md === "string" ? { notesMd: raw.notes_md } : {}),
        ...(typeof raw.published_at === "string" ? { publishedAt: raw.published_at } : {}),
        ...(typeof raw.api_version === "string" ? { apiVersion: raw.api_version } : {}),
      };

      const updateRequired = raw.update_required === true ||
        Boolean(minSupportedVersion && compareSemver(this.state.currentVersion, minSupportedVersion) < 0);
      const updateAvailable = raw.update_available === true ||
        compareSemver(this.state.currentVersion, latest.version) < 0;

      const hasUpdate = updateRequired || updateAvailable;
      const sameActiveDownload = isSameRelease(this.activeDownload?.target, latest) &&
        isChannelCompatible(this.state.channel, latest.channel);
      const preserveDownload = hasUpdate && !manualChannelUpgradeOnly && (sameActiveDownload || this.getVerifiedInstaller(latest));
      return this.updateState({
        status: updateRequired ? "update-required" : updateAvailable ? "update-available" : "up-to-date",
        latest,
        ...(this.platform === "linux" && { availableFormat, manualChannelUpgradeOnly }),
        downloadPageUrl: `${this.state.origin}/download?channel=${latest.channel}`,
        minSupportedVersion,
        checkedAt,
        error: undefined,
        ...(!preserveDownload && this.resetDownload(hasUpdate ? latest.fileSize : undefined)),
      });
    } catch (error) {
      if (signal.aborted) return this.getState();
      logUpdateFailure("check", error);
      return this.updateState({
        status: "error",
        checkedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requireOfficialBuild() {
    if (this.updatesBlocked) throw forbidden("Unofficial builds cannot update automatically.", { code: "UNOFFICIAL_BUILD" });
  }

  async downloadVerifiedUpdate(): Promise<DesktopUpdateState> {
    this.requireOfficialBuild();
    if (this.installInFlight) return this.getState();
    while (this.checkInFlight) {
      await this.checkInFlight.promise;
      if (this.installInFlight) return this.getState();
    }
    if (this.state.manualChannelUpgradeOnly) {
      throw failedPrecondition("前往下载页获取与当前安装格式相同的安装包，再按原渠道升级。");
    }
    const latest = this.state.latest;
    if (this.activeDownload) {
      if (latest && isSameRelease(this.activeDownload.target, latest) && isChannelCompatible(this.state.channel, latest.channel)) {
        return this.activeDownload.promise;
      }
      this.abortActiveDownload();
    }
    if (!latest || !isChannelCompatible(this.state.channel, latest.channel) || compareSemver(this.state.currentVersion, latest.version) >= 0) {
      throw failedPrecondition("Check for an available update before downloading an installer.");
    }
    if (this.getVerifiedInstaller(latest)) return this.getState();

    const reset = this.resetDownload(latest.fileSize);
    const abort = new AbortController();
    const id = ++this.nextDownloadId;
    const promise = Promise.resolve().then(() => this.runDownload(id, latest, abort.signal)).finally(() => {
      if (this.activeDownload?.id === id) this.activeDownload = undefined;
    });
    this.activeDownload = { id, target: latest, abort, promise };
    this.updateState({ ...reset, downloadState: "downloading" });
    return promise;
  }

  private async runDownload(id: number, target: LatestReleaseInfo, signal: AbortSignal): Promise<DesktopUpdateState> {
    const assertCurrent = () => {
      if (signal.aborted || this.activeDownload?.id !== id || !isSameRelease(this.state.latest, target) ||
          !isChannelCompatible(this.state.channel, target.channel)) {
        throw failedPrecondition("更新版本或渠道已变更，旧安装包下载已中止。");
      }
    };
    let stagingDir: string | undefined;
    let stage: "download" | "verify" = "download";
    let downloadedBytes = 0;
    let totalBytes = target.fileSize ?? 0;
    try {
      assertCurrent();
      const url = validateReleaseUrl(target.downloadUrl, this.allowLoopbackHttp);
      const filename = safeDownloadFilename(url, target.version, target.os, target.arch, this.state.installFormat);
      const targetDir = join(this.downloadsDir, "hikoo-updates");
      await mkdir(targetDir, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      const finalPath = join(targetDir, filename);
      // Keep the real installer extension so native verification selects the proper OS format.
      stagingDir = await mkdtemp(join(targetDir, ".download-"));
      const partPath = join(stagingDir, filename);
      signal.throwIfAborted();
      const clientKey = await this.ensureClientKey();
      const stream = await openStreamWithRedirects(
        url,
        this.allowLoopbackHttp,
        { "X-Hikoo-Client-Version": this.state.currentVersion },
        signal,
        this.egressEndpoint,
        { origin: this.state.origin, headers: { "X-Hikoo-Client-Key": clientKey } },
      );
      const contentLen = Number.parseInt(String(stream.headers["content-length"] ?? "0"), 10);
      if (Number.isFinite(contentLen) && contentLen > 0) totalBytes = contentLen;
      const hash = createHash("sha256");
      let lastEmit = 0;
      const progress = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          downloadedBytes += chunk.length;
          if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
            callback(unavailable("Update installer exceeded the maximum supported download size."));
            return;
          }
          hash.update(chunk);
          const now = Date.now();
          if (!signal.aborted && now - lastEmit >= 150) {
            lastEmit = now;
            this.updateState({ downloadedBytes, totalBytes });
          }
          callback(null, chunk);
        },
      });
      await pipeline(stream, progress, createWriteStream(partPath, { mode: 0o600 }), { signal });
      stage = "verify";

      const actualSha256 = hash.digest("hex");
      if (actualSha256 !== target.sha256.toLowerCase()) {
        throw failedPrecondition(
          `Downloaded installer failed SHA-256 verification (expected ${target.sha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…).`,
        );
      }

      const ed25519Verified = Boolean(this.releasePublicKeyPem &&
        verifyReleaseEd25519Signature(target, actualSha256, this.releasePublicKeyPem));
      if (this.requireSignature && !ed25519Verified) {
        throw failedPrecondition("Downloaded installer failed Ed25519 release signature verification.");
      }

      if (this.verifyOsSignatureFn) {
        try {
          await this.verifyOsSignatureFn(partPath, this.platform, !this.requireWindowsAuthenticode && ed25519Verified);
        } catch (sigErr) {
          const detail = sigErr instanceof Error ? sigErr.message : String(sigErr);
          throw failedPrecondition(`Downloaded installer failed OS code-signature verification: ${detail}`);
        }
      }

      if (this.state.installFormat === "appimage") await chmod(partPath, 0o700);
      assertCurrent();
      // Publish the file and its state together, even when releases reuse an installer filename.
      stage = "download";
      renameSync(partPath, finalPath);
      this.verifiedRelease = target;
      this.activeDownload = undefined;
      this.updateState({
        downloadState: "verified",
        downloadedBytes,
        totalBytes: totalBytes || downloadedBytes,
        downloadedPath: finalPath,
        verifiedSha256: actualSha256,
        downloadError: undefined,
      });
    } catch (error) {
      assertCurrent();
      this.activeDownload = undefined;
      logUpdateFailure(stage, error);
      const message = error instanceof Error ? error.message : String(error);
      this.updateState({ downloadState: "error", downloadedBytes, totalBytes, downloadError: message });
      throw error;
    } finally {
      if (stagingDir) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    return this.getState();
  }

  private getVerifiedInstaller(latest = this.state.latest) {
    const { downloadedPath: path, downloadState, verifiedSha256, channel, currentVersion } = this.state;
    const release = this.verifiedRelease;
    if (this.state.manualChannelUpgradeOnly || downloadState !== "verified" || !path || !verifiedSha256 || !release || !latest || !isSameRelease(release, latest) ||
        verifiedSha256.toLowerCase() !== latest.sha256.toLowerCase() || !isChannelCompatible(channel, release.channel) ||
        compareSemver(currentVersion, release.version) >= 0) return undefined;
    return { path, release, sha256: verifiedSha256.toLowerCase() };
  }

  async installAndRestart(): Promise<DesktopInstallResult> {
    this.requireOfficialBuild();
    if (this.installInFlight) return this.installInFlight;
    const installer = this.getVerifiedInstaller();
    if (!installer) {
      if (this.state.downloadState === "verified" || this.verifiedRelease) {
        this.updateState(this.resetDownload(this.state.latest?.fileSize));
      }
      throw failedPrecondition("请先下载并验证更新安装包。");
    }
    const { path, release, sha256 } = installer;
    const isInstallerCurrent = () => {
      const current = this.getVerifiedInstaller();
      return current?.path === path && current.sha256 === sha256 && isSameRelease(current.release, release);
    };
    const assertInstallerCurrent = () => {
      if (!isInstallerCurrent()) {
        throw failedPrecondition("更新版本或渠道已变更，请重新下载安装包。");
      }
    };
    const installing = Promise.resolve().then(async (): Promise<DesktopInstallResult> => {
      const digestFailure = await this.verifyCachedInstaller(path, sha256).then(
        () => undefined, () => failedPrecondition("更新安装包校验失败，请重新下载。"),
      );
      try {
        // An earlier check can still publish a replacement while the installer is locked.
        if (this.checkInFlight) await this.checkInFlight.promise;
        assertInstallerCurrent();
        if (digestFailure) throw digestFailure;
        if (this.installAndRestartFn) {
          if (await this.installAndRestartFn(path, release) !== false) return { started: true, mode: "auto-install", path };
          assertInstallerCurrent();
        }
        await this.openInstaller(path);
        await this.quitForInstaller?.();
        return { started: true, mode: "installer", path };
      } catch (error) {
        logUpdateFailure(error === digestFailure ? "verify" : "install", error);
        const failure = isVortexError(error) ? error : unavailable("安装更新失败，请重新下载安装包后重试。");
        this.installInFlight = undefined;
        if (!isInstallerCurrent()) {
          this.updateState(this.state.downloadState === "verified"
            ? this.resetDownload(this.state.latest?.fileSize)
            : { installState: "idle", installError: undefined });
        } else {
          const corruptInstaller = digestFailure !== undefined && error === digestFailure;
          if (corruptInstaller) this.verifiedRelease = undefined;
          this.updateState({
            ...(corruptInstaller && {
              downloadState: "error", downloadedPath: undefined, verifiedSha256: undefined, downloadError: failure.message,
            }),
            installState: "error", installError: failure.message,
          });
        }
        throw failure;
      }
    });
    this.installInFlight = installing;
    this.updateState({ installState: "installing", installError: undefined });
    return installing;
  }

  private async verifyCachedInstaller(path: string, expectedSha256: string): Promise<void> {
    const file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_DOWNLOAD_BYTES) throw Error("Invalid installer file.");
      const hash = createHash("sha256");
      for await (const bytes of file.createReadStream({ autoClose: false, end: MAX_DOWNLOAD_BYTES })) hash.update(bytes);
      if (hash.digest("hex") !== expectedSha256) throw Error("Installer digest mismatch.");
    } finally {
      await file.close();
    }
  }

  async openDownloadedUpdate(): Promise<{ opened: true; path: string }> {
    this.requireOfficialBuild();
    const filePath = this.getVerifiedInstaller()?.path;
    if (!filePath) {
      throw failedPrecondition("No SHA-256 verified update installer is ready to open.");
    }
    await this.openInstaller(filePath);
    return { opened: true, path: filePath };
  }

  private async openInstaller(filePath: string): Promise<void> {
    if (!this.openPathFn) throw unavailable("Opening local installers is unavailable in this environment.");
    const openErr = await this.openPathFn(filePath);
    if (openErr) throw unavailable(`Could not open installer: ${openErr}`);
  }

  revealDownloadedUpdate(): { revealed: true; path: string } {
    this.requireOfficialBuild();
    const filePath = this.getVerifiedInstaller()?.path;
    if (!filePath) {
      throw failedPrecondition("No SHA-256 verified update installer is available.");
    }
    if (!this.showItemInFolderFn) throw unavailable("Revealing local files is unavailable in this environment.");
    this.showItemInFolderFn(filePath);
    return { revealed: true, path: filePath };
  }
}
