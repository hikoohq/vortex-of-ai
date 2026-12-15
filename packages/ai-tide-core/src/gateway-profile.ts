import { lstat, mkdir, realpath } from "node:fs/promises";
import { failedPrecondition } from "@hikoo-core/ai-law-contracts";

export function gatewayBaseUrl(baseUrl: string, withVersion: boolean): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "");
  // The loopback gateway's `/g/<id>` is a route prefix even when the ID is "v1".
  const root = /^\/g\/[^/]+$/.test(path) ? path : path.replace(/\/v1$/, "");
  url.pathname = root + (withVersion ? "/v1" : "");
  return url.pathname === "/" ? url.href.replace(/\/(?=[?#]|$)/, "") : url.href;
}

const activeProfiles = new Set<string>();

export async function reserveGatewayProfile(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  const badMode = process.platform !== "win32" && Boolean(info.mode & 0o077);
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || badMode)
    throw failedPrecondition("The gateway adapter requires a private profile directory (0700).");
  const root = await realpath(path);
  if (activeProfiles.has(root))
    throw failedPrecondition("This gateway profile already has an active session. Close it before opening another.",
      { code: "GATEWAY_PROFILE_IN_USE" });
  activeProfiles.add(root);
  let released = false;
  return () => {
    if (!released) activeProfiles.delete(root);
    released = true;
  };
}
