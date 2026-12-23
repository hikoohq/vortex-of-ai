import { execFile } from "node:child_process";
import { createHash, randomBytes, verify as cryptoVerify } from "node:crypto";
import { constants as fsConstants, createWriteStream } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { failedPrecondition, invalidArgument, isVortexError, unavailable, type NetworkEgressEndpoint } from "@hikoo-core/ai-law-contracts";
import { isLiteralLoopbackHost, resolveHikooHome } from "@hikoo-core/ai-scroll-spec";
import { DEFAULT_PLATFORM_ORIGIN } from "@hikoo-core/ai-throne-runtime";
import { openProxyConnection, systemProxyFor } from "@hikoo-core/ai-tide-core/net";
import { waitForProcessExit } from "./autostart.js";
import { isPermissionError, readMacosBundleIdentifier } from "./macos-app-location.js";

const execFileAsync = promisify(execFile);
type MacosUpdateCommand = (file: string, args: string[], options: { timeout: number }) =>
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
  currentVersion: string;
  appCode: string;
  channel: UpdateChannel;
  os: string;
  arch: string;
  origin: string;
  downloadPageUrl: string;
  status: UpdateCheckStatus;
  latest?: LatestReleaseInfo;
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

export interface DesktopUpdateServiceOptions {
  currentVersion: string;
  standalonePlugin?: string;
  origin?: string;
  channel?: UpdateChannel;
  platform?: NodeJS.Platform;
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
  verifyOsSignature?: (filePath: string, platform: NodeJS.Platform) => Promise<void>;
  /** When true, runs native OS code-signature verification (codesign/spctl on macOS, Authenticode on Windows). */
  verifyNativeSignature?: boolean;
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

function safeDownloadFilename(url: URL, version: string, osName: string, arch: string): string {
  const rawName = basename(decodeURIComponent(url.pathname || "")).replace(/[^A-Za-z0-9._-]/g, "_");
  if (rawName && rawName !== "." && rawName !== ".." && rawName.length <= 160 && /\.[A-Za-z0-9]+$/.test(rawName)) {
    return rawName;
  }
  const ext = osName === "macos" ? "dmg" : osName === "windows" ? "exe" : "tar.gz";
  return `Hikoo-${version}-${osName}-${arch}.${ext}`;
}

async function requestUpdate(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
  timeoutMessage: string,
  endpoint?: DesktopUpdateServiceOptions["egressEndpoint"],
): Promise<IncomingMessage> {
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
  const socket = proxy?.url ? (await openProxyConnection(url, proxy, timeoutMs)).socket : undefined;
  const client = url.protocol === "https:" ? httpsRequest : httpRequest;
  try {
    return await new Promise((resolve, reject) => {
      const req = client(url, {
        ...(socket ? { createConnection: () => socket } : { agent: false }),
        method: "GET", headers, timeout: timeoutMs, rejectUnauthorized: true,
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

async function fetchJson(url: URL, headers: Record<string, string>, endpoint?: DesktopUpdateServiceOptions["egressEndpoint"]) {
  const res = await requestUpdate(url, { Accept: "application/json", ...headers }, 15_000, "Checking for updates timed out.", endpoint);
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
  endpoint?: DesktopUpdateServiceOptions["egressEndpoint"],
  sameOrigin?: { origin: string; headers: Record<string, string> },
): Promise<IncomingMessage> {
  let crossedOrigin = Boolean(sameOrigin && url.origin !== sameOrigin.origin);
  for (let redirects = 0; ; redirects++) {
    const hopHeaders = sameOrigin && !crossedOrigin && url.origin === sameOrigin.origin
      ? { ...headers, ...sameOrigin.headers }
      : headers;
    const res = await requestUpdate(url, hopHeaders, 30_000, "Update download timed out.", endpoint);
    const code = res.statusCode ?? 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume();
      if (redirects >= MAX_REDIRECTS) throw unavailable("Too many redirects while downloading update.");
      url = validateReleaseUrl(new URL(res.headers.location, url).toString(), allowLoopbackHttp);
      if (sameOrigin && url.origin !== sameOrigin.origin) crossedOrigin = true;
    } else {
      if (code === 200) return res;
      res.resume();
      throw unavailable(`Update download returned HTTP ${code}.`);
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
): Promise<void> {
  if (platform === "darwin") {
    if (filePath.toLowerCase().endsWith(".dmg")) {
      await execFileAsync("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "-v", filePath], { timeout: 30_000 });
      return;
    }
    await execFileAsync("/usr/bin/codesign", ["--verify", "--deep", "--strict", filePath], { timeout: 30_000 });
    return;
  }
  if (platform === "win32") {
    const escaped = filePath.replace(/'/g, "''");
    const { stdout } = await execFileAsync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-AuthenticodeSignature -FilePath '${escaped}').Status`],
      { timeout: 30_000 },
    );
    if (stdout.trim() !== "Valid") {
      throw new Error(`Windows Authenticode signature status is "${stdout.trim() || "Unknown"}"`);
    }
  }
}

export async function verifyMacosUpdateBundle(
  bundlePath: string, bundleId: string, expectedVersion: string, run: MacosUpdateCommand = execFileAsync,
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

async function exchangeAppBundles(current: string, staged: string, run: MacosUpdateCommand): Promise<void> {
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
  run: MacosUpdateCommand = execFileAsync,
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
  private readonly allowLoopbackHttp: boolean;
  private readonly downloadsDir: string;
  private readonly clientKeyPath: string;
  private readonly platform: NodeJS.Platform;
  private readonly egressEndpoint?: DesktopUpdateServiceOptions["egressEndpoint"];
  private readonly releasePublicKeyPem?: string;
  private readonly requireSignature: boolean;
  private readonly verifyOsSignatureFn?: (filePath: string, platform: NodeJS.Platform) => Promise<void>;
  private readonly onChange?: (state: DesktopUpdateState) => void;
  private readonly openPathFn?: (filePath: string) => Promise<string>;
  private readonly showItemInFolderFn?: (filePath: string) => void;
  private readonly installAndRestartFn?: DesktopUpdateServiceOptions["installAndRestart"];
  private readonly quitForInstaller?: DesktopUpdateServiceOptions["quitForInstaller"];
  private state: DesktopUpdateState;
  private verifiedRelease?: LatestReleaseInfo;
  private clientKey?: string;
  private clientKeyInFlight?: Promise<string>;
  private checkInFlight?: Promise<DesktopUpdateState>;
  private downloadInFlight?: Promise<DesktopUpdateState>;
  private installInFlight?: Promise<DesktopInstallResult>;

  constructor(options: DesktopUpdateServiceOptions) {
    const currentVersion = options.currentVersion.trim().replace(/^v/, "");
    if (!isValidFullSemver(currentVersion)) {
      throw invalidArgument(`Invalid currentVersion "${options.currentVersion}".`);
    }
    const envOrigin = process.env.HIKOO_MARKET_ORIGIN;
    const allowLoopback = options.allowLoopbackHttp ?? Boolean(envOrigin && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?/.test(envOrigin));
    const normalized = normalizeOrigin(options.origin ?? envOrigin, allowLoopback);
    this.allowLoopbackHttp = normalized.allowLoopbackHttp;
    this.downloadsDir = options.downloadsDir;
    this.clientKeyPath = options.clientKeyPath?.trim() || defaultClientKeyPath();
    this.platform = options.platform ?? process.platform;
    this.egressEndpoint = options.egressEndpoint;
    this.releasePublicKeyPem = options.releasePublicKeyPem?.trim() || process.env.HIKOO_RELEASE_PUBLIC_KEY_PEM?.trim() || undefined;
    this.requireSignature = Boolean(options.requireSignature || this.releasePublicKeyPem);
    this.verifyOsSignatureFn = options.verifyOsSignature ?? (options.verifyNativeSignature ? verifyNativeInstallerSignature : undefined);
    this.onChange = options.onChange;
    this.openPathFn = options.openPath;
    this.showItemInFolderFn = options.showItemInFolder;
    this.installAndRestartFn = options.installAndRestart;
    this.quitForInstaller = options.quitForInstaller;
    const envChannel = process.env.HIKOO_UPDATE_CHANNEL;
    const channel: UpdateChannel = options.channel ?? (envChannel === "beta" || envChannel === "stable" ? envChannel
      : SEMVER_RE.exec(currentVersion)?.[4] ? "beta" : "stable");
    const osName = mapReleasePlatform(options.platform);
    const arch = mapReleaseArch(options.arch);
    this.state = {
      currentVersion,
      appCode: mapAppCode(options.standalonePlugin),
      channel,
      os: osName,
      arch,
      origin: normalized.origin,
      downloadPageUrl: `${normalized.origin}/download?channel=${channel}`,
      status: "idle",
      downloadState: "idle",
      downloadedBytes: 0,
      totalBytes: 0,
      installState: "idle",
      canAutoInstall: Boolean(this.installAndRestartFn),
    };
  }

  getState(): DesktopUpdateState {
    return {
      ...this.state,
      ...(this.state.latest ? { latest: { ...this.state.latest } } : {}),
    };
  }

  isCheckInFlight(): boolean {
    return Boolean(this.checkInFlight);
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

  async checkForUpdates(options?: { channel?: UpdateChannel }): Promise<DesktopUpdateState> {
    if (this.installInFlight) return this.getState();
    if (options?.channel && options.channel !== this.state.channel) {
      if (options.channel !== "stable" && options.channel !== "beta") {
        throw invalidArgument("Update channel must be stable or beta.");
      }
      this.updateState({
        channel: options.channel,
        downloadPageUrl: `${this.state.origin}/download?channel=${options.channel}`,
        downloadState: "idle",
        downloadedBytes: 0,
        totalBytes: 0,
        downloadedPath: undefined,
        verifiedSha256: undefined,
        downloadError: undefined,
      });
    }
    if (this.checkInFlight) return this.checkInFlight;
    this.checkInFlight = this.runCheck().finally(() => {
      this.checkInFlight = undefined;
    });
    return this.checkInFlight;
  }

  private async runCheck(): Promise<DesktopUpdateState> {
    this.updateState({ status: "checking", error: undefined });
    const url = new URL("/api/releases/latest", this.state.origin);
    url.searchParams.set("app_code", this.state.appCode);
    url.searchParams.set("channel", this.state.channel);
    url.searchParams.set("os", this.state.os);
    url.searchParams.set("arch", this.state.arch);
    url.searchParams.set("client_version", this.state.currentVersion);

    try {
      const clientKey = await this.ensureClientKey();
      url.searchParams.set("client_key", clientKey);
      const res = await fetchJson(
        url,
        {
          "X-Hikoo-Client-Version": this.state.currentVersion,
          "X-Hikoo-Client-Key": clientKey,
        },
        this.egressEndpoint,
      );
      const checkedAt = new Date().toISOString();
      if (res.status === 404) {
        return this.updateState({
          status: "unavailable",
          latest: undefined,
          minSupportedVersion: undefined,
          checkedAt,
          error: undefined,
        });
      }
      if (res.status !== 200 || !res.body || typeof res.body !== "object" || Array.isArray(res.body)) {
        const msg = typeof (res.body as Record<string, unknown> | null)?.message === "string"
          ? String((res.body as Record<string, unknown>).message)
          : `Release service returned HTTP ${res.status}.`;
        return this.updateState({ status: "error", checkedAt, error: msg });
      }
      const raw = res.body as Record<string, unknown>;
      const version = typeof raw.version === "string" ? raw.version.trim() : "";
      const downloadUrlRaw = typeof raw.download_url === "string" ? raw.download_url.trim() : "";
      const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim().toLowerCase() : "";
      if (!isValidFullSemver(version) || !SHA256_RE.test(sha256) || !downloadUrlRaw) {
        return this.updateState({
          status: "error",
          checkedAt,
          error: "Release metadata is missing a valid version, HTTPS download URL, or SHA-256 digest.",
        });
      }
      const validatedDownload = validateReleaseUrl(downloadUrlRaw, this.allowLoopbackHttp);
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
        channel: raw.channel === "beta" ? "beta" : "stable",
        version,
        os: typeof raw.os === "string" ? raw.os : this.state.os,
        arch: typeof raw.arch === "string" ? raw.arch : this.state.arch,
        downloadUrl: validatedDownload.toString(),
        ...(githubReleaseUrl ? { githubReleaseUrl } : {}),
        sha256,
        ...(typeof raw.signature === "string" && raw.signature.trim() ? { signature: raw.signature.trim() } : {}),
        ...(typeof raw.file_size === "number" && raw.file_size > 0 ? { fileSize: raw.file_size } : {}),
        ...(minSupportedVersion ? { minSupportedVersion } : {}),
        ...(typeof raw.notes_md === "string" ? { notesMd: raw.notes_md } : {}),
        ...(typeof raw.published_at === "string" ? { publishedAt: raw.published_at } : {}),
        ...(typeof raw.api_version === "string" ? { apiVersion: raw.api_version } : {}),
      };

      const updateRequired = raw.update_required === true ||
        Boolean(minSupportedVersion && compareSemver(this.state.currentVersion, minSupportedVersion) < 0);
      const updateAvailable = raw.update_available === true ||
        compareSemver(this.state.currentVersion, latest.version) < 0;

      const sameVerifiedArtifact = this.state.downloadState === "verified" && this.state.verifiedSha256 === latest.sha256;
      return this.updateState({
        status: updateRequired ? "update-required" : updateAvailable ? "update-available" : "up-to-date",
        latest,
        minSupportedVersion,
        checkedAt,
        error: undefined,
        ...(sameVerifiedArtifact
          ? {}
          : {
              downloadState: "idle",
              downloadedBytes: 0,
              totalBytes: latest.fileSize ?? 0,
              downloadedPath: undefined,
              verifiedSha256: undefined,
              downloadError: undefined,
            }),
      });
    } catch (error) {
      return this.updateState({
        status: "error",
        checkedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async downloadVerifiedUpdate(): Promise<DesktopUpdateState> {
    if (this.installInFlight) return this.getState();
    if (this.downloadInFlight) return this.downloadInFlight;
    const latest = this.state.latest;
    if (!latest) throw failedPrecondition("Check for updates before downloading an installer.");
    if (this.state.downloadState === "verified" && this.state.verifiedSha256 === latest.sha256 && this.state.downloadedPath) {
      return this.getState();
    }
    this.downloadInFlight = this.runDownload(latest).finally(() => {
      this.downloadInFlight = undefined;
    });
    return this.downloadInFlight;
  }

  private async runDownload(latest: LatestReleaseInfo): Promise<DesktopUpdateState> {
    const url = validateReleaseUrl(latest.downloadUrl, this.allowLoopbackHttp);
    const filename = safeDownloadFilename(url, latest.version, latest.os, latest.arch);
    const targetDir = join(this.downloadsDir, "hikoo-updates");
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    const finalPath = join(targetDir, filename);
    // Keep the real installer extension so native verification selects the proper OS format.
    const stagingDir = await mkdtemp(join(targetDir, ".download-"));
    const partPath = join(stagingDir, filename);

    this.updateState({
      downloadState: "downloading",
      downloadedBytes: 0,
      totalBytes: latest.fileSize ?? 0,
      downloadedPath: undefined,
      verifiedSha256: undefined,
      downloadError: undefined,
    });

    try {
      const clientKey = await this.ensureClientKey();
      const stream = await openStreamWithRedirects(
        url,
        this.allowLoopbackHttp,
        { "X-Hikoo-Client-Version": this.state.currentVersion },
        this.egressEndpoint,
        { origin: this.state.origin, headers: { "X-Hikoo-Client-Key": clientKey } },
      );
      const contentLen = Number.parseInt(String(stream.headers["content-length"] ?? "0"), 10);
      const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : (latest.fileSize ?? 0);
      const hash = createHash("sha256");
      const out = createWriteStream(partPath, { mode: 0o600 });
      let downloadedBytes = 0;
      let lastEmit = 0;

      await new Promise<void>((resolvePromise, reject) => {
        const fail = (err: unknown) => {
          stream.destroy();
          out.destroy();
          reject(err);
        };
        stream.on("data", (chunk: Buffer) => {
          downloadedBytes += chunk.length;
          if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
            fail(unavailable("Update installer exceeded the maximum supported download size."));
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            stream.pause();
            out.once("drain", () => stream.resume());
          }
          const now = Date.now();
          if (now - lastEmit >= 150) {
            lastEmit = now;
            this.updateState({ downloadedBytes, totalBytes });
          }
        });
        stream.once("error", fail);
        out.once("error", fail);
        stream.once("end", () => out.end());
        out.once("finish", () => resolvePromise());
      });

      const actualSha256 = hash.digest("hex").toLowerCase();
      if (actualSha256 !== latest.sha256.toLowerCase()) {
        await rm(partPath, { force: true });
        const err = failedPrecondition(
          `Downloaded installer failed SHA-256 verification (expected ${latest.sha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…).`,
        );
        this.updateState({
          downloadState: "error",
          downloadedBytes,
          totalBytes,
          downloadError: err.message,
        });
        throw err;
      }

      if (this.requireSignature) {
        if (!this.releasePublicKeyPem || !verifyReleaseEd25519Signature(latest, actualSha256, this.releasePublicKeyPem)) {
          await rm(partPath, { force: true });
          const err = failedPrecondition(
            "Downloaded installer failed Ed25519 release signature verification.",
          );
          this.updateState({
            downloadState: "error",
            downloadedBytes,
            totalBytes,
            downloadError: err.message,
          });
          throw err;
        }
      }

      if (this.verifyOsSignatureFn) {
        try {
          await this.verifyOsSignatureFn(partPath, this.platform);
        } catch (sigErr) {
          await rm(partPath, { force: true });
          const detail = sigErr instanceof Error ? sigErr.message : String(sigErr);
          const err = failedPrecondition(`Downloaded installer failed OS code-signature verification: ${detail}`);
          this.updateState({
            downloadState: "error",
            downloadedBytes,
            totalBytes,
            downloadError: err.message,
          });
          throw err;
        }
      }

      await rename(partPath, finalPath);
      this.verifiedRelease = latest;
      return this.updateState({
        downloadState: "verified",
        downloadedBytes,
        totalBytes: totalBytes || downloadedBytes,
        downloadedPath: finalPath,
        verifiedSha256: actualSha256,
        downloadError: undefined,
      });
    } catch (error) {
      await rm(partPath, { force: true }).catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      if (this.state.downloadState !== "error") {
        this.updateState({ downloadState: "error", downloadError: message });
      }
      throw error;
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async installAndRestart(): Promise<DesktopInstallResult> {
    if (this.installInFlight) return this.installInFlight;
    const { downloadedPath: path, downloadState, verifiedSha256 } = this.state;
    const release = this.verifiedRelease;
    if (downloadState !== "verified" || !path || !verifiedSha256 || !release)
      throw failedPrecondition("请先下载并验证更新安装包。");
    const installing = Promise.resolve().then(async (): Promise<DesktopInstallResult> => {
      this.updateState({ installState: "installing", installError: undefined });
      if (compareSemver(this.state.currentVersion, release.version) >= 0)
        throw failedPrecondition("更新安装包的版本必须高于当前应用版本。");
      try {
        await this.verifyCachedInstaller(path, verifiedSha256);
      } catch {
        const error = failedPrecondition("更新安装包校验失败，请重新下载。");
        this.updateState({ downloadState: "error", downloadedPath: undefined, verifiedSha256: undefined, downloadError: error.message });
        this.verifiedRelease = undefined;
        throw error;
      }
      if (this.installAndRestartFn && await this.installAndRestartFn(path, release) !== false)
        return { started: true, mode: "auto-install", path };
      await this.openInstaller(path);
      await this.quitForInstaller?.();
      return { started: true, mode: "installer", path };
    }).catch((error: unknown) => {
      const failure = isVortexError(error) ? error : unavailable("安装更新失败，请重新下载安装包后重试。");
      this.updateState({ installState: "error", installError: failure.message });
      this.installInFlight = undefined;
      throw failure;
    });
    this.installInFlight = installing;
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
    const filePath = this.state.downloadedPath;
    if (this.state.downloadState !== "verified" || !filePath) {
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
    const filePath = this.state.downloadedPath;
    if (this.state.downloadState !== "verified" || !filePath) {
      throw failedPrecondition("No SHA-256 verified update installer is available.");
    }
    if (!this.showItemInFolderFn) throw unavailable("Revealing local files is unavailable in this environment.");
    this.showItemInFolderFn(filePath);
    return { revealed: true, path: filePath };
  }
}
