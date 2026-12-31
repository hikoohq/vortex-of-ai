import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const windowsBinary = fileURLToPath(new URL("../dist/hikoo-pty-helper.exe", import.meta.url));
const unixBinary = fileURLToPath(new URL("../dist/hikoo-pty-helper", import.meta.url));
const script = fileURLToPath(import.meta.url);
const run = promisify(execFile);

export function resolveWindowsPtyHelperArtifact(supplied, required = false) {
  const artifact = supplied ? resolve(supplied) : windowsBinary;
  if (!existsSync(artifact)) {
    if (supplied || required) throw new Error(`Missing Windows PTY helper: ${artifact}. Supply HIKOO_WIN_PTY_HELPER or --win-pty-helper.`);
    return;
  }
  if (statSync(artifact).isFile()) {
    const file = openSync(artifact, "r");
    try {
      const header = Buffer.alloc(64), signature = Buffer.alloc(4);
      if (readSync(file, header, 0, header.length, 0) === header.length && header.readUInt16LE(0) === 0x5a4d &&
          readSync(file, signature, 0, signature.length, header.readUInt32LE(0x3c)) === signature.length &&
          signature.readUInt32LE(0) === 0x00004550) return artifact;
    } finally { closeSync(file); }
  }
  throw new Error(`Invalid Windows PTY helper PE file: ${artifact}`);
}

export function resolveLinuxPtyHelperArtifact(supplied, required = false, arch = "x64") {
  const native = process.platform === "linux" && process.arch === arch;
  const artifact = supplied ? resolve(supplied) : native && unixBinary;
  if (!artifact || !existsSync(artifact)) {
    if (supplied || required) throw new Error(`Missing Linux PTY helper for ${arch}. Supply HIKOO_LINUX_PTY_HELPER.`);
    return;
  }
  if (statSync(artifact).isFile()) {
    if (arch !== "x64") return artifact;
    const file = openSync(artifact, "r");
    try {
      const header = Buffer.alloc(20);
      // ELF64, little-endian, EM_X86_64.
      if (readSync(file, header, 0, header.length, 0) === header.length && header.readUInt32BE(0) === 0x7f454c46 &&
          header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === 62) return artifact;
    } finally { closeSync(file); }
  }
  throw new Error(`Invalid Linux PTY helper ELF file for ${arch}: ${artifact}`);
}

async function validMacCache(binary, universal) {
  try {
    if (universal) {
      const { stdout } = await run("xcrun", ["lipo", "-archs", binary]);
      const archs = stdout.trim().split(/\s+/);
      if (!archs.includes("arm64") || !archs.includes("x86_64")) return false;
    }
    await run("/usr/bin/codesign", ["--verify", "--strict", binary]);
    return true;
  } catch {
    return false;
  }
}

export async function buildPtyHelper({ force = false } = {}) {
  const darwin = process.platform === "darwin";
  const linux = process.platform === "linux";
  const windows = process.platform === "win32";
  if (!linux && !darwin && !windows) throw new Error("PTY helper requires macOS, Linux or Windows.");
  const source = fileURLToPath(new URL(windows ? "../native/hikoo-pty-helper.cs" : "../native/hikoo-pty-helper.c", import.meta.url));
  const binary = windows ? windowsBinary : unixBinary;
  const darwinDefault = darwin && !process.env.CC && !process.env.SDKROOT;
  const signIdentity = process.env.MACOS_SIGN_IDENTITY?.trim() || "-";
  const releaseSigning = darwin && signIdentity !== "-";
  const current = await stat(binary).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!force && !releaseSigning && current?.isFile() &&
      current.mtimeMs >= Math.max((await stat(source)).mtimeMs, (await stat(script)).mtimeMs) &&
      (!darwin || await validMacCache(binary, darwinDefault))) {
    if (!windows) await chmod(binary, 0o755);
    return binary;
  }

  const out = dirname(binary);
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(join(out, ".pty-build-"));
  try {
    const temporary = join(dir, windows ? "hikoo-pty-helper.exe" : "hikoo-pty-helper");
    if (windows) {
      const system = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      const compiler = ["Framework64", "Framework"].map(framework =>
        join(system, "Microsoft.NET", framework, "v4.0.30319", "csc.exe")).find(existsSync);
      if (!compiler) throw new Error("Windows PTY helper requires the .NET Framework v4 csc.exe compiler.");
      await run(compiler, ["/nologo", "/target:exe", "/optimize+", "/platform:anycpu", `/out:${temporary}`, source]);
      resolveWindowsPtyHelperArtifact(temporary, true);
      await rename(temporary, binary);
      return binary;
    }
    const args = ["-O2", "-std=c11", "-Wall", "-Wextra", "-Werror", source, "-o", temporary];
    if (darwinDefault) {
      const compiler = ["--sdk", "macosx", "cc"], target = "-mmacosx-version-min=13.0";
      try {
        await run("xcrun", [...compiler, "-arch", "arm64", "-arch", "x86_64", target, ...args]);
      } catch (error) {
        if (process.env.HIKOO_REQUIRE_UNIVERSAL === "1") throw error;
        const detail = error.stderr?.trim() || error.message;
        console.warn(`[build-pty-helper] Universal build failed, falling back to host architecture: ${detail}`);
        await run("xcrun", [...compiler, target, ...args]);
      }
    } else {
      await run(process.env.CC || "cc", [...args, ...(linux ? ["-lutil"] : [])]);
    }
    await chmod(temporary, 0o755);
    if (darwin) {
      const options = releaseSigning ? ["--options", "runtime", "--timestamp"] : [];
      await run("/usr/bin/codesign", ["--force", "--sign", signIdentity, ...options, temporary]);
      await run("/usr/bin/codesign", ["--verify", "--strict", temporary]);
    }
    await rename(temporary, binary);
    return binary;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && script === resolve(process.argv[1])) {
  console.log(await buildPtyHelper());
}
