import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { ThroneClient } from "../client.js";
import { resolveCommunityRuntime } from "../community-sandbox.js";
import { writeLauncher } from "../launchers.js";
import { openExternalTui } from "../terminal-apps.js";
import { packRelease, setTestEnv, temporaryDirectory } from "./daemon-fixture.js";

async function appBundle(t: TestContext) {
  const root = await realpath(await temporaryDirectory(t, "hb-"));
  const contents = join(root, "Applications", "Gate of AI.app", "Contents");
  const mainDir = join(contents, "MacOS");
  const helperDir = join(contents, "Frameworks", "Gate of AI Helper.app", "Contents", "MacOS");
  const resources = join(contents, "Resources");
  await Promise.all([mainDir, helperDir, resources].map(dir => mkdir(dir, { recursive: true })));
  return { root, contents, resources, main: join(mainDir, "Gate of AI"), helper: join(helperDir, "Gate of AI Helper") };
}

test("a packaged daemon from the Helper reads the outer signed bundles and requests the main executable", {
  skip: process.platform !== "darwin", timeout: 10_000,
}, async t => {
  const { root, resources, main, helper } = await appBundle(t);
  const home = await temporaryDirectory(t, "hb-data-");
  const background = join(root, "background.json");
  const bundled = join(resources, "bundled-plugins");
  const dist = join(resources, "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist");
  await Promise.all([mkdir(bundled), mkdir(dist, { recursive: true }), symlink(process.execPath, main), symlink(process.execPath, helper)]);
  await Promise.all(["service-entry.mjs", "module-worker.mjs"].map(name => copyFile(new URL("../" + name, import.meta.url), join(dist, name))));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const id = "hikoo.packaged-fixture";
  await packRelease(bundled, id, "1.0.0", privateKey);
  await writeFile(join(resources, "official-key.pem"), publicKey.export({ type: "spki", format: "pem" }));
  setTestEnv(t, "HIKOO_HOME", home);
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(root, "private"));
  setTestEnv(t, "HIKOO_BUNDLED_PLUGINS_DIR", "");
  setTestEnv(t, "HIKOO_ADAPTER_PACKAGES", "");
  const bootstrap = [
    'import childProcess from "node:child_process";',
    'import { EventEmitter } from "node:events";',
    'import { writeFileSync } from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    'const [service, helper, home, background] = process.argv.slice(1);',
    'const spawn = childProcess.spawn;',
    'childProcess.spawn = (command, args, options) => {',
    '  if (args[0] !== "--background") return spawn(command, args, options);',
    '  writeFileSync(background, JSON.stringify({ command, args, runAsNode: options.env.ELECTRON_RUN_AS_NODE ?? null }));',
    '  return Object.assign(new EventEmitter(), { unref() {} });',
    '};',
    'syncBuiltinESMExports();',
    'Object.defineProperty(process, "execPath", { value: helper });',
    'process.argv = [helper, service, "--throne-service", "--hikoo-home", home];',
    'await import(pathToFileURL(service).href);',
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", bootstrap, join(dist, "service-entry.mjs"), helper, home, background], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  const client = await ThroneClient.connect({ home, role: "control", autoSpawn: false, waitForService: true });
  try {
    assert.equal(await client.call(id, "probe", {}), "1.0.0");
    for (let i = 0; i < 40; i++) {
      const saved = await readFile(background, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (saved === undefined) { await delay(25); continue; }
      assert.deepEqual(JSON.parse(saved), { command: main, args: ["--background", "--hikoo-home", await realpath(home)], runAsNode: null });
      await client.request("daemon.shutdown");
      assert.deepEqual(await exited, [0, null], stderr);
      return;
    }
    assert.fail("The service did not request a background shell. " + stderr);
  } finally {
    client.close();
  }
});

test("community and terminal launches use the Helper and the sandbox library root stays outside it", {
  skip: process.platform !== "darwin",
}, async t => {
  const { root, contents, main, helper } = await appBundle(t);
  await Promise.all([main, helper].map(path => writeFile(path, "", { mode: 0o700 })));
  const execPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
  Object.defineProperty(process, "execPath", { value: main });
  Object.defineProperty(process.versions, "electron", { value: "45.8.2", configurable: true });
  t.after(() => {
    Object.defineProperty(process, "execPath", execPath);
    Reflect.deleteProperty(process.versions, "electron");
  });
  assert.deepEqual(await resolveCommunityRuntime(), { path: helper, libraries: [contents] });
  const launcher = await writeLauncher(root, "", "darwin");
  assert.ok((await readFile(launcher, "utf8")).includes("fileURLWithPath(" + JSON.stringify(helper) + ")"));
  const prepared = Error("stop after inspecting the TUI request");
  const terminal = { id: "terminal", name: "Terminal", bundle: "com.apple.Terminal", launch: "document", preferred: true } as const;
  for (const runAsNode of ["1", "0"]) {
    const env = { ELECTRON_RUN_AS_NODE: runAsNode };
    await assert.rejects(openExternalTui(root, terminal, { command: main, args: [], cwd: root, env }, async () => {
      const launchers = join(root, "launchers");
      const staged = (await readdir(launchers)).find(name => name.startsWith("tui-"));
      assert.ok(staged);
      const { command } = JSON.parse(await readFile(join(launchers, staged, "launch.json"), "utf8"));
      assert.equal(command, runAsNode === "1" ? helper : main);
      throw prepared;
    }), prepared);
  }
});
