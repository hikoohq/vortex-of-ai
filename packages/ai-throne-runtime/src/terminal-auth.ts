import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DETAIL_CODES, unavailable } from "@hikoo-core/ai-law-contracts";
import { runProcess } from "@hikoo-core/ai-tide-core";
import { writeLauncher } from "./launchers.js";
import type { EmbeddedTerminals } from "./pty-manager.js";
import { discoverDefaultWindowsTerminal, discoverTerminalApps, openExternalTui, resolveTerminalApp } from "./terminal-apps.js";

export async function openAuthTerminal(privateRoot: string, entry: string, env: Record<string, string>,
  onExit: (success: boolean) => void, terminals?: EmbeddedTerminals, args: string[] = ["auth", "login"]) {
  if (terminals?.pty.supported && terminals.shellOnline()) {
    const { terminalId } = await terminals.pty.open({
      kind: "auth", title: "Harness login", cwd: homedir(), command: entry, args, env, focus: true,
    }, ({ exitCode, signal }) => onExit(exitCode === 0 && !signal));
    return async (stop: boolean) => { if (stop) await terminals.pty.kill(terminalId); };
  }
  if (process.platform === "win32" || process.platform === "linux") {
    const app = process.platform === "linux"
      ? resolveTerminalApp(await discoverTerminalApps(), "auto")
      : await discoverDefaultWindowsTerminal();
    const launch = await openExternalTui(privateRoot, app, { cwd: homedir(), command: entry, args, env });
    let watching = true;
    void launch.done.then(code => { if (watching) onExit(code === 0); },
      () => { if (watching) onExit(false); });
    return async () => {
      watching = false;
      await launch.stop();
    };
  }
  const root = join(privateRoot, "launchers");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "auth-"));
  const done = join(dir, "done"), cancel = join(dir, "cancel");
  let launcher: string | undefined;
  let exited = false;
  const watcher = watch(dir, { persistent: false }, (_event, name) => {
    if (name !== "done" || exited) return;
    exited = true;
    void readFile(done, "utf8").then(code => onExit(code === "0"), () => onExit(false));
  });
  const clean = async () => {
    watcher.close();
    if (launcher) await rm(launcher, { force: true });
    await rm(dir, { force: true, recursive: true });
  };
  try {
    launcher = await writeLauncher(privateRoot, `const {spawn} = require('node:child_process');
const {existsSync, renameSync, writeFileSync} = require('node:fs');
const done = ${JSON.stringify(done)}, cancel = ${JSON.stringify(cancel)};
if (!existsSync(${JSON.stringify(dir)}) || existsSync(cancel)) process.exit(0);
const child = spawn(${JSON.stringify(entry)}, ${JSON.stringify(args)},
  {stdio:'inherit',cwd:${JSON.stringify(homedir())},env:{TERM:process.env.TERM||'xterm-256color',...${JSON.stringify(env)}}});
let stopping = false;
const poll = setInterval(() => {
  if (stopping || (!existsSync(cancel) && existsSync(require('node:path').dirname(done)))) return;
  stopping = true;
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 500).unref();
}, 100);
function finish(code) {
  clearInterval(poll);
  if (!stopping && existsSync(require('node:path').dirname(done))) {
    const temp = done + '.tmp';
    writeFileSync(temp, String(code), {mode:0o600});
    renameSync(temp, done);
  }
  process.exitCode = code;
}
process.on('SIGHUP', () => child.kill('SIGHUP'));
process.on('SIGINT', () => child.kill('SIGINT'));
child.on('error', () => finish(1));
child.on('exit', code => finish(code ?? 1));\n`);
    const opened = await runProcess("open", ["-a", "Terminal", launcher]);
    if (opened.code !== 0)
      throw unavailable("Could not open the isolated login terminal.", { code: DETAIL_CODES.TERMINAL_START_FAILED });
  } catch (error) {
    await clean();
    throw error;
  }
  return async (stop: boolean) => {
    if (stop) await writeFile(cancel, "", { mode: 0o600 });
    // Removing the directory also signals a running launcher to stop.
    await clean();
  };
}
