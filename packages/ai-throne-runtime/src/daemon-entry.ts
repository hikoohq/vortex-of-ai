import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { ensureMacLoginShellPath, redactLogText, hikooEnv, resolveMacMainAppExecPath } from "@hikoo-core/ai-tide-core";
import { attachDaemonShutdown, resolveDaemonVersion, startThroneDaemon } from "./daemon.js";
import { servicePaths } from "./local-security.js";
import { configureProcessLogFile, defaultLogger, setProcessLogBatching } from "./plugin-logger.js";

function logFatalAndExit(kind: string, error: unknown): never {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`${new Date().toISOString()} [ERROR] [throne:daemon] ${kind}: ${redactLogText(detail)}\n`);
  process.exit(1);
}
process.on("uncaughtException", (error) => logFatalAndExit("Uncaught exception", error));
process.on("unhandledRejection", (reason) => logFatalAndExit("Unhandled rejection", reason));

const argument = (name: string) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const privateHome = argument("--hikoo-private-home");
if (privateHome) process.env.HIKOO_PRIVATE_HOME = privateHome;
const { home, privateRoot } = await servicePaths(argument("--hikoo-home"));
configureProcessLogFile(privateRoot);
if (process.platform === "darwin") {
  const startupWait = new AbortController();
  try {
    await Promise.race([ensureMacLoginShellPath(), delay(1_500, undefined, { signal: startupWait.signal })]);
  } finally {
    // Cancel only the startup timer, leaving the shared login-shell probe running.
    startupWait.abort();
  }
}
const version = await resolveDaemonVersion(import.meta.url);
if (version) process.env.HIKOO_APP_VERSION = version;
else delete process.env.HIKOO_APP_VERSION;
const adapterPackages = hikooEnv.adapterPackages || undefined;
let shutdown: ReturnType<typeof attachDaemonShutdown> | undefined;
const daemon = await startThroneDaemon({
  home,
  version,
  adapterPackages: adapterPackages?.split(",").map((s) => s.trim()).filter(Boolean),
  onStopping: () => shutdown?.onStopping(),
});
if (daemon) {
  shutdown = attachDaemonShutdown(daemon);
  setProcessLogBatching(true);
  if (process.argv.includes("--throne-service")) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveMacMainAppExecPath(), ["--background", "--hikoo-home", home], {
      detached: true, stdio: "ignore", windowsHide: true, env,
    });
    child.once("error", (error) => defaultLogger("daemon").warn("Failed to launch the background shell.", { error }));
    child.unref();
  }
  await daemon.closed;
  shutdown.finish();
}
