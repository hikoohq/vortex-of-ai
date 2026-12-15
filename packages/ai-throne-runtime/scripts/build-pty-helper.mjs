import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const source = fileURLToPath(new URL("../native/hikoo-pty-helper.c", import.meta.url));
const binary = fileURLToPath(new URL("../dist/hikoo-pty-helper", import.meta.url));
const script = fileURLToPath(import.meta.url);
const run = promisify(execFile);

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
  if (!linux && !darwin) throw new Error("PTY helper requires macOS or Linux.");
  const darwinDefault = darwin && !process.env.CC && !process.env.SDKROOT;
  const signIdentity = process.env.MACOS_SIGN_IDENTITY?.trim() || "-";
  const releaseSigning = darwin && signIdentity !== "-";
  const current = await stat(binary).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!force && !releaseSigning && current?.isFile() &&
      current.mtimeMs >= Math.max((await stat(source)).mtimeMs, (await stat(script)).mtimeMs) &&
      (!darwin || await validMacCache(binary, darwinDefault))) {
    await chmod(binary, 0o755);
    return binary;
  }

  const out = dirname(binary);
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(join(out, ".pty-build-"));
  try {
    const temporary = join(dir, "hikoo-pty-helper");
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
