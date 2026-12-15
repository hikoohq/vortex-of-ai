import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { forbidden, failedPrecondition } from "@hikoo-core/ai-law-contracts";
import { isPathWithin, hikooEnv } from "@hikoo-core/ai-tide-core";
import { resolveHikooHome } from "@hikoo-core/ai-scroll-spec";

/** File in the private directory that holds the token for Hikoo's own host roles (`shell`, `control`). */
export const hostTokenFile = "daemon-host.json";

export async function privateDirectory(path: string, create = true) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const st = await lstat(path);
  if (!st.isDirectory()) throw forbidden("Expected a private directory.");
  return realpath(path);
}

export async function servicePaths(override?: string, { create = true } = {}) {
  const root = resolveHikooHome(override ?? hikooEnv.home);
  if (create) await mkdir(root, { recursive: true, mode: 0o700 });
  const home = await realpath(root);
  const runtime = await privateDirectory(join(home, "runtime"), create);
  const tag = createHash("sha256").update(home).digest("hex").slice(0, 20);
  const base =
    hikooEnv.privateHome ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA || homedir(), "Hikoo", "private")
      : process.platform === "darwin"
        ? join(homedir(), "Library", "Application Support", "Hikoo", "private")
        : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "hikoo", "private"));
  if (!isAbsolute(base) || isPathWithin(home, base))
    throw forbidden("Private credentials require a location outside the open data root.");
  const configuredPrivateRoot = join(base, tag);
  const privateRoot = await privateDirectory(configuredPrivateRoot, create).catch(error => {
    if (!create && error.code === "ENOENT") return configuredPrivateRoot;
    throw error;
  });
  if (isPathWithin(home, privateRoot))
    throw forbidden("Private credentials resolve inside the open data root.");
  let endpoint = join(runtime, "throne.sock");
  if (process.platform === "win32") endpoint = "\\\\.\\pipe\\hikoo-" + tag;
  else if (Buffer.byteLength(endpoint) > 96) {
    // A launcher can pass the canonical data root separately from its short HIKOO_HOME.
    const homes = new Set([root, ...(hikooEnv.home ? [resolveHikooHome(hikooEnv.home)] : [])]);
    for (const candidate of homes) {
      const shortRuntime = join(candidate, "runtime"), shortEndpoint = join(shortRuntime, "throne.sock");
      if (Buffer.byteLength(shortEndpoint) <= 96 && await realpath(shortRuntime).catch(() => undefined) === runtime) {
        endpoint = shortEndpoint;
        break;
      }
    }
    if (Buffer.byteLength(endpoint) > 96) {
      const parent = process.env.TMPDIR || process.env.XDG_RUNTIME_DIR || tmpdir();
      if (!parent || !isAbsolute(parent))
        throw failedPrecondition("A local runtime directory is required for the socket.");
      endpoint = join(await privateDirectory(join(await realpath(parent), "hikoo-" + tag), create), "s");
      if (Buffer.byteLength(endpoint) > 96) throw failedPrecondition("Local socket path is too long.");
    }
  }
  return {
    home,
    runtime,
    privateRoot,
    endpoint,
    tag,
    discovery: join(runtime, "daemon.json"),
    /** Kept out of the open data root: the discovery token admits only `cli`. */
    hostToken: join(privateRoot, hostTokenFile),
    lock: join(runtime, "daemon.lock"),
  };
}

export type ServicePaths = Awaited<ReturnType<typeof servicePaths>>;

export async function privateKey(file: string, create = false) {
  if (create) {
    try {
      const f = await open(file, "wx", 0o600);
      try {
        await f.writeFile(randomBytes(32));
      } finally {
        await f.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  const b = await readFile(file);
  if (b.length !== 32) throw forbidden("Invalid service credential.");
  return b;
}
