import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { inflateRawSync } from "node:zlib";
import { DETAIL_CODES, failedPrecondition, invalidArgument, unavailable, VortexError, XRAY_VERSION,
  type ProxyKernelSource } from "@hikoo-core/ai-law-contracts";
import { findPathExecutables, isExecutableFile, readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { downloadHttps, type DownloadProxy } from "./public-download.js";

export const XRAY_REPOSITORY = "https://github.com/XTLS/Xray-core";
const assets: Partial<Record<string, readonly [string, string]>> = {
  "darwin-arm64": ["Xray-macos-arm64-v8a.zip", "233f0c66681cd0726f81a6b2b6ed6a5710869e312047b522e46ed53035bebd26"],
  "darwin-x64": ["Xray-macos-64.zip", "488963e676e06f5e48547f9dd38116aaca8de4234959b4272ae8f284e658dfd0"],
  "linux-x64": ["Xray-linux-64.zip", "b651f7e1d9966ee2c1b1ee1bf8b52c72771824d3065dce96bbc8bcc19ed95f82"],
  "linux-arm64": ["Xray-linux-arm64-v8a.zip", "64ed6858982a7f5eb85d88b811089063bd4f17561f4c8f44e0f1dc8e6f6430be"],
  "win32-x64": ["Xray-windows-64.zip", "1262522266337b824f07beb8e1375786b437683b3890105469088f8e17e0a69d"],
  "win32-arm64": ["Xray-windows-arm64-v8a.zip", "9fdd48ff890e54ffdc37f92df9037c940fe4d4f914755b70cc644b97e9678a83"],
};
const executableName = process.platform === "win32" ? "xray.exe" : "xray";
const runVersion = promisify(execFile);
const maxBinaryBytes = 128 * 1024 * 1024;
const maxArchiveBytes = 64 * 1024 * 1024;
const crcTable = Uint32Array.from({ length: 256 }, (_, num) => {
  for (let bit = 0; bit < 8; bit++) num = (num >>> 1) ^ ((num & 1) ? 0xedb88320 : 0);
  return num;
});

export function verifyXrayDigest(actual: Buffer, expected: string): void {
  const locked = Buffer.from(expected, "hex");
  if (actual.length !== locked.length || !timingSafeEqual(actual, locked))
    throw failedPrecondition("Xray archive SHA256 does not match the official release.", { code: DETAIL_CODES.PROXY_KERNEL_SHA256_MISMATCH });
}

export function extractXrayBinary(archive: Buffer, name: string): Buffer {
  const invalid = () => failedPrecondition("Invalid Xray release ZIP archive.", { code: DETAIL_CODES.PROXY_KERNEL_DOWNLOAD_FAILED });
  let end = archive.length - 22;
  const floor = Math.max(0, end - 65535);
  for (; end >= floor; end--) {
    if (archive.readUInt32LE(end) === 0x06054b50 && end + 22 + archive.readUInt16LE(end + 20) === archive.length) break;
  }
  if (end < floor || archive.readUInt32LE(end + 4) !== 0) throw invalid();
  const start = archive.readUInt32LE(end + 16);
  const limit = start + archive.readUInt32LE(end + 12);
  if (limit !== end) throw invalid();
  let binary: Buffer | undefined;
  for (let pos = start; pos < limit;) {
    if (pos + 46 > limit || archive.readUInt32LE(pos) !== 0x02014b50) throw invalid();
    const names = archive.readUInt16LE(pos + 28);
    const next = pos + 46 + names + archive.readUInt16LE(pos + 30) + archive.readUInt16LE(pos + 32);
    if (next > limit) throw invalid();
    const filename = archive.subarray(pos + 46, pos + 46 + names);
    const entry = pos;
    pos = next;
    if (!filename.equals(Buffer.from(name))) continue;

    const local = archive.readUInt32LE(entry + 42);
    const length = archive.readUInt32LE(entry + 20), size = archive.readUInt32LE(entry + 24);
    const method = archive.readUInt16LE(entry + 10);
    if (binary || (archive.readUInt16LE(entry + 8) & 1) || archive.readUInt16LE(entry + 34) ||
        size < 1 || size > maxBinaryBytes || local + 30 > start ||
        archive.readUInt32LE(local) !== 0x04034b50 || archive.readUInt16LE(local + 8) !== method) throw invalid();
    const localNameEnd = local + 30 + archive.readUInt16LE(local + 26);
    const data = localNameEnd + archive.readUInt16LE(local + 28);
    if (data + length > start || !archive.subarray(local + 30, localNameEnd).equals(filename)) throw invalid();
    const compressed = archive.subarray(data, data + length);
    try {
      if (method === 0) binary = compressed;
      else if (method === 8) binary = inflateRawSync(compressed, { maxOutputLength: size });
      else throw invalid();
    } catch { throw invalid(); }
    let crc = 0xffffffff;
    for (const byte of binary) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
    if (binary.length !== size || ((crc ^ 0xffffffff) >>> 0) !== archive.readUInt32LE(entry + 16)) throw invalid();
  }
  if (!binary) throw invalid();
  return binary;
}

export interface XrayBinary {
  path: string;
  version: string;
  source: Exclude<ProxyKernelSource, "none">;
}

function systemBinaries() {
  const PATH = (process.env.PATH ?? process.env.Path ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  const standardDirs = process.platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [];
  return findPathExecutables([executableName], { env: { ...process.env, PATH }, extraDirs: standardDirs });
}

export class XrayKernel {
  readonly managedBinaryPath: string;
  private readonly binding: string;

  constructor(home: string, private readonly proxy: DownloadProxy, private readonly discover = systemBinaries) {
    this.managedBinaryPath = join(home, "kernels", "xray", executableName);
    this.binding = join(home, "xray-kernel.json");
  }

  async customPath(): Promise<string | null> {
    return (await readJsonFile<{ customBinaryPath?: string }>(this.binding))?.customBinaryPath ?? null;
  }

  async inspect(path: string, source: XrayBinary["source"]): Promise<XrayBinary | undefined> {
    if (typeof path !== "string" || path.length > 1024 || !isAbsolute(path) || /[\x00-\x1f\x7f]/.test(path)) return;
    try {
      const resolved = await realpath(path);
      if (!/^xray(?:\.exe)?$/i.test(basename(resolved)) || !await isExecutableFile(resolved)) return;
      const { stdout } = await runVersion(resolved, ["version"], {
        timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true, env: { PATH: "" },
      });
      const version = /^Xray\s+(\d+\.\d+\.\d+)/.exec(stdout)?.[1];
      if (version) return { path: resolved, version, source };
    } catch { /* skip an invalid or unavailable binary */ }
  }

  async find(customPath?: string | null): Promise<XrayBinary | undefined> {
    const custom = customPath === undefined ? await this.customPath() : customPath;
    const preferred = (custom ? await this.inspect(custom, "custom") : undefined) ??
      await this.inspect(this.managedBinaryPath, "managed");
    if (preferred) return preferred;
    for (const path of await this.discover()) {
      const binary = await this.inspect(path, "system");
      if (binary) return binary;
    }
  }

  async validateLocal(path: string): Promise<XrayBinary> {
    const binary = await this.inspect(path, "custom");
    if (!binary) throw invalidArgument("Select an executable Xray binary by its absolute path.", { code: DETAIL_CODES.PROXY_KERNEL_INVALID_BINARY });
    return binary;
  }

  bind(binary: XrayBinary) {
    return writeJsonAtomic(this.binding, { customBinaryPath: binary.path });
  }

  async uninstall() {
    await rm(this.managedBinaryPath, { force: true });
    await rm(join(dirname(this.managedBinaryPath), "NOTICE-MPL-2.0.txt"), { force: true });
    await rm(this.binding, { force: true });
  }

  async install(commit: (publish: () => Promise<void>) => Promise<void>, signal: AbortSignal): Promise<void> {
    const asset = assets[process.platform + "-" + process.arch];
    if (!asset) throw new VortexError("NOT_SUPPORTED", "Xray is unavailable for this platform.", {
      code: DETAIL_CODES.PROXY_KERNEL_UNSUPPORTED_PLATFORM,
    });
    const [file, expected] = asset;
    const dest = dirname(this.managedBinaryPath);
    await mkdir(dest, { recursive: true, mode: 0o700 });
    const tmp = await mkdtemp(join(dest, ".xray-"));
    try {
      const archive = join(tmp, file);
      const hash = createHash("sha256");
      const failure = () => unavailable("Could not download the official Xray release.", { code: DETAIL_CODES.PROXY_KERNEL_DOWNLOAD_FAILED });
      try {
        const downloadTimeout = 300_000;
        const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(downloadTimeout)]);
        const response = await downloadHttps(XRAY_REPOSITORY + "/releases/download/" + XRAY_VERSION + "/" + file,
          downloadTimeout, this.proxy, downloadSignal);
        if (response.statusCode !== 200) { response.destroy(); throw failure(); }
        let bytes = 0;
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            idle.refresh();
            bytes += chunk.length;
            if (bytes > maxArchiveBytes) return done(failure());
            hash.update(chunk);
            done(null, chunk);
          },
        });
        const idle = setTimeout(() => meter.destroy(failure()), 40_000).unref();
        try {
          await pipeline(response, meter, createWriteStream(archive, { flags: "wx", mode: 0o600 }), { signal: downloadSignal });
        } finally { clearTimeout(idle); }
      } catch { throw failure(); }
      verifyXrayDigest(hash.digest(), expected);
      const binary = join(tmp, executableName);
      await writeFile(binary, extractXrayBinary(await readFile(archive), executableName), { flag: "wx", mode: 0o755 });
      const installed = await this.inspect(binary, "managed");
      if (installed?.version !== XRAY_VERSION.slice(1)) throw failure();
      const notice = "NOTICE-MPL-2.0.txt";
      await writeFile(join(tmp, notice), "Xray-core " + XRAY_VERSION + " is licensed under MPL-2.0.\n" +
        XRAY_REPOSITORY + "\nhttps://mozilla.org/MPL/2.0/\n", { flag: "wx", mode: 0o644 });
      await commit(async () => {
        await rename(join(tmp, notice), join(dest, notice));
        await rename(binary, this.managedBinaryPath);
        await rm(this.binding, { force: true });
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
