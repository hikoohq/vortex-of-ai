import { deepStrictEqual, ok, strictEqual } from "node:assert";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureMacLoginShellPath, findPathExecutables, stopOwned } from "./process.js";

test("macOS PATH keeps existing precedence, reads the login PATH, and coalesces callers", { skip: process.platform === "win32" }, async t => {
  const tools = await mkdtemp(join(tmpdir(), "hikoo-path-"));
  t.after(() => rm(tools, { recursive: true, force: true }));
  const command = join(tools, "fixture-tool");
  await writeFile(command, "", { mode: 0o700 });
  const env = { HOME: "/fixture-home", PATH: "/first::/broken\nentry:/second:/first",
    SHELL: " /usr/local/bin/bash ", ELECTRON_RUN_AS_NODE: "1", TERM: "xterm" };
  const exec = t.mock.fn(async (shell: string, args: string[], options: { env: NodeJS.ProcessEnv; timeoutMs: number }) => {
    strictEqual(shell, "/usr/local/bin/bash");
    deepStrictEqual(args, ["-ilc", "printf '__HIKOO_LOGIN_PATH__%s__HIKOO_LOGIN_PATH__' \"$PATH\""]);
    deepStrictEqual(options, { env: { HOME: env.HOME, PATH: env.PATH, SHELL: shell, TERM: "dumb", DISABLE_AUTO_UPDATE: "true" }, timeoutMs: 8000 });
    return "rc welcome\n__HIKOO_LOGIN_PATH__" + tools + ":/second:/login:/bad\0path__HIKOO_LOGIN_PATH__\nrc finished";
  });
  const options = { platform: "darwin", env, exec, isExecutable: async () => true } as const;
  const names = await Promise.all([ensureMacLoginShellPath(options), ensureMacLoginShellPath(options)]);
  deepStrictEqual(names, [env.PATH, env.PATH]);
  deepStrictEqual(env.PATH.split(":").slice(0, 6), ["/first", "/second", tools, "/login", "/opt/homebrew/bin", "/opt/homebrew/sbin"]);
  deepStrictEqual(await findPathExecutables(["fixture-tool"], { env }), [await realpath(command)]);
  strictEqual(env.TERM, "xterm");
  strictEqual(env.ELECTRON_RUN_AS_NODE, "1");
  strictEqual(await ensureMacLoginShellPath(options), env.PATH);
  strictEqual(exec.mock.callCount(), 1);
});

test("login shell failure or malformed output uses common directories and rejects an unapproved shell", async () => {
  const home = "/fixture-home";
  for (const shell of ["zsh", "/tmp/other-shell", "/opt/homebrew/bin/fish", "/bin/zsh; ignored"]) {
    const env = { SHELL: shell, PATH: "/existing" };
    const checked: string[] = [];
    const path = await ensureMacLoginShellPath({
      platform: "darwin", env, homeDir: home,
      isExecutable: async candidate => { checked.push(candidate); return candidate === "/bin/bash"; },
      exec: async candidate => {
        strictEqual(candidate, "/bin/bash");
        if (shell === "zsh") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        return "noise __HIKOO_LOGIN_PATH__/partial";
      },
    });
    deepStrictEqual(checked, ["/bin/zsh", "/bin/bash"]);
    strictEqual(path, ["/existing", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin",
      ...[".local/bin", ".volta/bin", ".fnm/current/bin", ".local/share/mise/shims", ".bun/bin", ".npm-global/bin", "Library/pnpm"]
        .map(dir => join(home, dir))].join(":"));
  }
});

test("macOS PATH uses the account login shell when SHELL is missing", async t => {
  const exec = t.mock.fn(async (_shell: string, _args: string[]) => "__HIKOO_LOGIN_PATH__/bash-tools__HIKOO_LOGIN_PATH__");
  const path = await ensureMacLoginShellPath({
    platform: "darwin", env: { PATH: "/existing" }, homeDir: "/fixture-home",
    loginShell: "/bin/bash", isExecutable: async () => true, exec,
  });
  strictEqual(exec.mock.callCount(), 1);
  const [shell, args] = exec.mock.calls[0].arguments;
  strictEqual(shell, "/bin/bash");
  strictEqual(args[0], "-ilc");
  deepStrictEqual(path?.split(":").slice(0, 2), ["/existing", "/bash-tools"]);
});

test("PATH enrichment is skipped on other platforms and can refresh the macOS cache", async t => {
  const env = { PATH: "/initial", HOME: "/fixture-home" };
  const exec = t.mock.fn(async () => "__HIKOO_LOGIN_PATH__/login__HIKOO_LOGIN_PATH__");
  const options = { env, exec, isExecutable: async () => true };
  for (const platform of ["linux", "win32"] as const)
    strictEqual(await ensureMacLoginShellPath({ ...options, platform }), "/initial");
  strictEqual(exec.mock.callCount(), 0);
  for (const force of [false, true])
    ok((await ensureMacLoginShellPath({ ...options, platform: "darwin", force }))?.includes("/login"));
  strictEqual(exec.mock.callCount(), 2);
});

test("macOS PATH retries a failed login shell and discovers versioned nvm executables", { skip: process.platform === "win32" }, async t => {
  const home = await mkdtemp(join(tmpdir(), "hikoo-nvm-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bins = ["v9.2.0", "v22.9.1", "v22.10.0"].map(version => join(home, ".nvm", "versions", "node", version, "bin"));
  await Promise.all(bins.map(bin => mkdir(bin, { recursive: true })));
  const executable = join(bins[2], "fixture-cli");
  await writeFile(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = { PATH: "/initial", HOME: home, SHELL: "/bin/bash" };
  let calls = 0;
  const options = { platform: "darwin" as const, env, isExecutable: async () => true,
    exec: async () => {
      if (++calls === 1) throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
      return "__HIKOO_LOGIN_PATH__/received-" + calls + "__HIKOO_LOGIN_PATH__";
    },
  };
  const fallback = (await ensureMacLoginShellPath(options))?.split(":");
  deepStrictEqual(fallback?.filter(path => bins.includes(path)), [...bins].reverse());
  deepStrictEqual(await findPathExecutables(["fixture-cli"], { env }), [await realpath(executable)]);
  ok((await ensureMacLoginShellPath(options))?.split(":").includes("/received-2"));
  await ensureMacLoginShellPath(options);
  strictEqual(calls, 2);
  ok((await ensureMacLoginShellPath({ ...options, force: true }))?.split(":").includes("/received-3"));
});

test("stopOwned waits for disappearance after an EPERM from a group probe", { skip: process.platform === "win32" }, async t => {
  const pid = 123_456;
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const kill = process.kill;
  t.mock.method(process, "kill", (group: number, signal?: NodeJS.Signals | number) => {
    if (group !== -pid) return kill(group, signal);
    signals.push(signal);
    if (signal === "SIGTERM") return true;
    throw Object.assign(new Error("Process group probe"), { code: signals.length === 2 ? "EPERM" : "ESRCH" });
  });
  strictEqual(await stopOwned({ pid } as ChildProcess), true);
  deepStrictEqual(signals, ["SIGTERM", 0, 0]);
});
