import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ensureMacLoginShellPath, redactLogText, hikooEnv } from "@hikoo-core/ai-tide-core";
import { startThroneDaemon } from "./daemon.js";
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
async function readPackagedDesktopVersion(): Promise<string | undefined> {
  // The daemon entry is unpacked, while the desktop manifest stays in the ASAR archive.
  const manifest = fileURLToPath(new URL("../../../../desktop/package.json", import.meta.url))
    .replace(/([\\/])app\.asar\.unpacked(?=[\\/])/, "$1app.asar");
  try {
    const { version } = JSON.parse(await readFile(manifest, "utf8"));
    return typeof version === "string" ? version : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
const privateHome = argument("--hikoo-private-home");
if (privateHome) process.env.HIKOO_PRIVATE_HOME = privateHome;
const { home, privateRoot } = await servicePaths(argument("--hikoo-home"));
configureProcessLogFile(privateRoot);
await ensureMacLoginShellPath();
const adapterPackages = hikooEnv.adapterPackages || undefined;
const daemon = await startThroneDaemon({
  home,
  version: process.env.HIKOO_APP_VERSION?.trim() || await readPackagedDesktopVersion(),
  adapterPackages: adapterPackages?.split(",").map((s) => s.trim()).filter(Boolean),
});
if (daemon) {
  const stop = () => {
    setProcessLogBatching(false);
    void daemon.stop();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  setProcessLogBatching(true);
  if (process.argv.includes("--throne-service")) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.execPath, ["--background", "--hikoo-home", home], {
      detached: true, stdio: "ignore", windowsHide: true, env,
    });
    child.once("error", (error) => defaultLogger("daemon").warn("Failed to launch the background shell.", { error }));
    child.unref();
  }
  await daemon.closed;
  setProcessLogBatching(false);
  process.exit(0);
}
