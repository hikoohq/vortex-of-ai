import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { failedPrecondition, type HarnessEnvironmentSpec } from "@hikoo-core/ai-law-contracts";
import { probeWorkspaceSeatbelt, seatbeltExecutable } from "@hikoo-core/ai-scroll-spec";
import { findPathExecutables } from "@hikoo-core/ai-tide-core";
import { playwrightProxyEnvKey } from "./harness-workspace-sandbox.js";
import { privateDirectory } from "./local-security.js";
import type { NetworkService } from "./network-service.js";

const networkRules = '(deny network-outbound)' +
  '(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';
const systemRules = "(deny lsopen)(deny user-preference-write)(deny appleevent-send)";
const loopback = "127.0.0.1,localhost,::1";
const nestedSeatbelt = /sandbox[_ -]?(?:apply|init).*operation not permitted|sandbox.*already (?:active|applied)|nested sandbox/i;

type Warning = { code: string; message: string };
export interface HarnessEgress {
  environment: HarnessEnvironmentSpec;
  entryPath: string;
  release(): Promise<void>;
  warning?: Warning;
  wrapMcpCommand?(command: string, defaultEnv: Record<string, string>, existingEnv?: Readonly<Record<string, unknown>>): Promise<string>;
  fallback?(error: unknown): { entryPath: string; environment: HarnessEnvironmentSpec; warning: Warning } | undefined;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function softLockdown(message: string): Warning {
  return { code: "HARNESS_EGRESS_LOCKDOWN_SOFT", message };
}

export async function prepareHarnessEgress(
  network: NetworkService, entryPath: string, kind: "cli" | "desktop",
  environment: HarnessEnvironmentSpec | undefined, privateRoot: string,
  options: { workspace?: { requested: boolean; rules?: string; tempRoot?: string; sandboxEnv?: Record<string, string> };
    spawnPrefix?: boolean } = {},
): Promise<HarnessEgress> {
  const port = await network.openHarnessProxy();
  let directory: string | undefined;
  const release = async () => {
    try { await port.release(); }
    finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  };
  const inherited = Object.entries(environment?.env ?? {}).filter(([key]) => !key.startsWith("HIKOO_SANDBOX_"));
  const env = { ...Object.fromEntries(inherited), NODE_USE_ENV_PROXY: "1",
    ...(options.workspace?.tempRoot && { HIKOO_SANDBOX_TMP_ROOT: options.workspace.tempRoot }),
    HTTP_PROXY: port.url, HTTPS_PROXY: port.url, ALL_PROXY: port.url, NO_PROXY: loopback,
    http_proxy: port.url, https_proxy: port.url, all_proxy: port.url, no_proxy: loopback };
  const unwrapped = { ...environment, env };
  const spec: HarnessEgress = { environment: unwrapped, entryPath, release };
  const requested = options.workspace?.requested === true;
  const writeRules = options.spawnPrefix ? options.workspace?.rules : undefined;
  const warning = (reason: string) => requested
    ? { code: "WORKSPACE_SANDBOX_UNAVAILABLE", message: reason + " Workspace write boundary is not applied." }
    : softLockdown(reason + " Proxy environment only.");
  if (requested && kind === "desktop") {
    spec.warning = warning("External desktop applications run outside the Hikoo CLI process sandbox.");
    return spec;
  }
  if (options.workspace && !options.spawnPrefix) {
    if (requested) spec.warning = warning("This Harness adapter does not support the Hikoo sandbox launcher.");
    if (!port.lockdown) return spec;
  }
  if (!port.lockdown && !requested) return spec;
  try {
    if (process.platform === "linux") {
      if (requested) spec.warning = warning("Workspace Seatbelt is available only on macOS.");
      else {
        const [bwrap] = await findPathExecutables(["bwrap"]);
        spec.warning = warning(bwrap ? "Bubblewrap cannot preserve the host loopback proxy while isolating the network."
          : "Bubblewrap is unavailable.");
      }
    } else if (process.platform !== "darwin" || kind !== "cli") {
      spec.warning = warning("This Harness launch cannot be wrapped by Seatbelt.");
    } else {
      const launches = await privateDirectory(join(privateRoot, "harness-launchers"));
      const profile = "(version 1)(allow default)" + systemRules + (writeRules ?? "") + (port.lockdown ? networkRules : "") +
        "(deny file-write* (subpath " + JSON.stringify(launches) + "))";
      const check = await probeWorkspaceSeatbelt(profile);
      if (!check.supported) {
        if (writeRules && !nestedSeatbelt.test(check.reason ?? ""))
          throw failedPrecondition("Could not apply the workspace write boundary.", { reason: check.reason });
        spec.warning = warning(check.reason ?? "Seatbelt could not start.");
      } else {
        const sessionDirectory = directory = await mkdtemp(join(launches, "session-"));
        const launcher = join(sessionDirectory, "launch");
        const command = [seatbeltExecutable, "-p", profile, ...(!options.spawnPrefix ? [entryPath] : [])];
        await writeFile(launcher, "#!/bin/sh\nunset HIKOO_SANDBOX_EXEC HIKOO_SANDBOX_WRITE_BOUNDARY HIKOO_SANDBOX_TMP_ROOT\nexec " + command.map(quote).join(" ") +
          ' "$@"\n', { flag: "wx", mode: 0o700 });
        spec.environment = { ...unwrapped, env: { ...env,
          // Browser sandbox overrides are safe only after the outer write boundary is available.
          ...(writeRules && options.workspace?.sandboxEnv),
          ...(port.lockdown && { [playwrightProxyEnvKey]: port.url }),
          ...(options.spawnPrefix && { HIKOO_SANDBOX_EXEC: launcher }),
          ...(writeRules && { HIKOO_SANDBOX_WRITE_BOUNDARY: "1" }),
        } };
        if (!options.spawnPrefix) spec.entryPath = launcher;
        if (writeRules) {
          let nextMcp = 0;
          spec.wrapMcpCommand = async (command, defaultEnv, existingEnv = {}) => {
            const path = join(sessionDirectory, "mcp-" + ++nextMcp);
            const exports = Object.entries(defaultEnv)
              .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !Object.hasOwn(existingEnv, key))
              .map(([key, value]) => "export " + key + "=" + quote(value));
            await writeFile(path, ["#!/bin/sh", ...exports, "exec " + quote(command) + ' "$@"', ""].join("\n"), {
              flag: "wx", mode: 0o700,
            });
            return path;
          };
        }
        if (!writeRules) spec.fallback = (error) => {
          const message = error instanceof Error ? error.message : String(error);
          if (!nestedSeatbelt.test(message)) return;
          return { entryPath, environment: unwrapped, warning: softLockdown("The Harness sandbox conflicts with Seatbelt. Proxy environment only.") };
        };
      }
    }
    return spec;
  } catch (error) { await release(); throw error; }
}
