import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runQoderWizard, type QoderWizardDriver, type QoderWizardInput } from "./qoder-wizard.js";
import { WizardTerminal } from "./wizard-terminal.js";
import { closeQoderHandovers, configureQoderGateway, hasQoderHandover, resolveQoderPtyHelper } from "./qoder-pty.js";
import { spawnOwned } from "./process.js";

test("Qoder PTY resolves the macOS bundled helper before the legacy unpacked helper", async t => {
  const root = await mkdtemp(join(tmpdir(), "Hikoo Qoder PTY "));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contents = join(root, "Hikoo.app", "Contents");
  const worker = join(contents, "Resources", "app.asar.unpacked", "node_modules", "@hikoo-core", "ai-throne-runtime", "dist", "module-worker.mjs");
  const legacy = join(dirname(worker), "hikoo-pty-helper");
  const external = join(contents, "Helpers", "hikoo-pty-helper");
  await mkdir(dirname(legacy), { recursive: true });
  await writeFile(legacy, "legacy", { mode: 0o755 });
  assert.equal(resolveQoderPtyHelper(worker), legacy);
  await mkdir(dirname(external), { recursive: true });
  await writeFile(external, "external", { mode: 0o755 });
  assert.equal(resolveQoderPtyHelper(worker), external);
  assert.equal(resolveQoderPtyHelper(worker.replace("app.asar.unpacked", "app.asar")), external);
  assert.equal(resolveQoderPtyHelper(join(root, "dist", "module-worker.mjs")), join(root, "dist", "hikoo-pty-helper"));
});

test("private macOS PTY logs in on the same terminal, isolates the key and hands off on ambiguity",
  { skip: process.platform !== "darwin", timeout: 50_000 }, async t => {
  const devNull = await open("/dev/null", "r");
  const child = await spawnOwned("/usr/bin/script", ["-q", "/dev/null", "/usr/bin/true"], { stdio: [devNull.fd, "ignore", "pipe"] });
  const stderr: Buffer[] = [];
  child.stderr?.on("data", chunk => stderr.push(chunk));
  const code = await new Promise(resolve => child.once("close", resolve));
  await devNull.close();
  if (code !== 0 && /openpty: Operation not permitted/i.test(Buffer.concat(stderr).toString())) {
    t.skip("This process cannot allocate a macOS PTY.");
    return;
  }
  assert.equal(code, 0);
  const root = await mkdtemp(join(process.cwd(), ".qoder-pty-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(closeQoderHandovers);
  const script = join(root, "fixture.mjs");
  const saved = join(root, "saved");
  const request = await startLoopback(t);
  const cli = [
    "#!" + process.execPath,
    'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
    'const saved = ' + JSON.stringify(saved) + ';',
    'const modelFile = saved + "-name";',
    String.raw`
let step = existsSync(saved) ? "main" : "login", input = "", url, model;
function screen(...lines) { process.stdout.write("\x1b[2J\x1b[1;1H" + lines.join("\r\n")); }
function option(label) { return "\x1b[7m" + label + "\x1b[0m"; }
async function enter(value) {
  if (step === "login" && value === "continue-login") { step = "main"; screen("qoder>"); }
  else if (step === "main" && value === "/model") {
    step = "menu";
    if (existsSync(saved + "-handover")) screen(option("Custom"), "Custom", "terminal " + process.pid);
    else screen(option("Custom"));
  }
  else if (step === "menu" && value === "manual-exit") {
    screen("manual interaction " + process.pid);
    setTimeout(() => process.exit(0), 80);
  }
  else if (step === "menu") {
    step = "custom";
    screen(...(existsSync(saved) ? [readFileSync(modelFile, "utf8")] : []), option("Add custom model…"));
  } else if (step === "custom") { step = "provider"; screen(option("OpenAI")); }
  else if (step === "provider") { step = "base"; screen("Base URL:"); }
  else if (step === "base") { url = value; step = "model"; screen("Model ID:"); }
  else if (step === "model") {
    model = value; step = "key";
    if (model === "unsafe") screen("Loopback is blocked"); else screen("API Key:");
  } else if (step === "key") {
    step = "busy";
    if (value.startsWith("hikoo-loopback-probe-")) {
      const response = await fetch(url + "/chat/completions", { method: "POST",
        headers: { authorization: "Bearer " + value, "content-type": "application/json" }, body: JSON.stringify({ model }) });
      screen(response.status === 401 ? "HTTP 401" : "Unexpected response");
    } else {
      if (value !== "fixture-live-credential") { screen("Invalid API Key"); return; }
      process.stdout.write(value.slice(0, 9));
      await new Promise(resolve => setTimeout(resolve, 20));
      process.stdout.write(value.slice(9));
      writeFileSync(saved, "yes");
      writeFileSync(modelFile, model);
      screen("Model saved");
    }
  }
}
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdin.on("data", Buffer => {
  for (const char of Buffer.toString()) {
    if (char === "\r" || char === "\n") { void enter(input); input = ""; }
    else if (char >= " ") input += char;
  }
});
if (step === "login") screen("Login required", "terminal " + process.pid);
else screen("qoder>");
`,
  ].join("\n");
  await writeFile(script, cli, { mode: 0o700 });
  const token = "hikoo-loopback-probe-" + "a".repeat(24);
  const input = { modelId: "fixture", baseUrl: request.url + "/v1", entryPath: script, timeoutMs: 7000 };
  const attachments: Array<{ path: string; output: string; closed: Promise<unknown> }> = [];
  const attach = async ({ socketPath }: { socketPath: string }) => {
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(socketPath))).mode & 0o777, 0o700);
    const socket = connect(socketPath);
    const record = { path: socketPath, output: "", closed: once(socket, "close") };
    attachments.push(record);
    let sent = false;
    socket.on("data", chunk => {
      record.output += chunk.toString();
      if (sent) return;
      if (record.output.includes("Login required")) {
        sent = true;
        socket.write("continue-login\r");
      } else if (record.output.includes("Custom")) {
        sent = true;
        socket.write("manual-exit\r");
      }
    });
    await once(socket, "connect");
  };
  const run = (options: Parameters<typeof configureQoderGateway>[1]) =>
    configureQoderGateway("global", options, root, undefined, attach);
  const abort = await run({ ...input, modelId: "unsafe", phase: "probe", probeToken: token });
  assert.equal(abort.errorCode, "LOOPBACK_ABORT");
  assert.deepEqual(request.received, []);
  const probe = await run({ ...input, phase: "probe", probeToken: token });
  assert.deepEqual([probe.ok, probe.saved, probe.stage], [true, false, "destination"]);
  assert.deepEqual(request.received, [{ model: "fixture", authorization: "Bearer " + token }]);
  await assert.rejects(readFile(saved), { code: "ENOENT" });
  const missingProof = await configureQoderGateway("global",
    { ...input, phase: "commit", probeToken: "hikoo-loopback-probe-" + "b".repeat(24), apiKey: "fixture-live-credential" }, root);
  assert.equal(missingProof.errorCode, "LOOPBACK_ABORT");
  const committed = await run({ ...input, phase: "commit", probeToken: token, apiKey: "fixture-live-credential" });
  assert.deepEqual([committed.ok, committed.saved, committed.stage], [true, true, "readback"]);
  assert.ok(!JSON.stringify(committed).includes("fixture-live-credential"));
  assert.equal(attachments.length, 3);
  for (const attachment of attachments) {
    await attachment.closed;
    assert.match(attachment.output, /Login required/);
    assert.ok(!attachment.output.includes("fixture-live-credential"));
    await assert.rejects(stat(attachment.path), { code: "ENOENT" });
  }
  await rm(saved);
  await writeFile(saved + "-handover", "");
  await run({ ...input, phase: "probe", probeToken: "hikoo-loopback-probe-" + "c".repeat(24) });
  const [login, manual] = attachments.slice(3);
  assert.ok(login && manual);
  await manual.closed;
  const pid = /terminal (\d+)/.exec(login.output)?.[1];
  assert.ok(pid);
  assert.match(manual.output, new RegExp("manual interaction " + pid));
  assert.equal(hasQoderHandover(), false);
  for (let check = 0; check < 30; check++) {
    if (!await stat(manual.path).catch(() => undefined)) break;
    await delay(10);
  }
  await assert.rejects(stat(manual.path), { code: "ENOENT" });
});

async function startLoopback(t: TestContext) {
  const received: Array<{ model: string; authorization?: string }> = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    received.push({ model: JSON.parse(data).model, authorization: req.headers.authorization });
    res.writeHead(401).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { received, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port };
}

test("virtual terminal resolves split ANSI sequences, retraced cursor and highlighted choice", () => {
  const term = new WizardTerminal();
  term.consume("old\x1b[");
  term.consume("2J\x1b[1;1HExtra\r\n\x1b[7mCus");
  term.consume("tom\x1b[0m\r\nunrelated");
  assert.deepEqual(term.view(), [{ text: "Extra", selected: false }, { text: "Custom", selected: true }, { text: "unrelated", selected: false }]);
  term.consume("\x1b[2;1H\x1b[2KNew");
  assert.deepEqual(term.view()[1], { text: "New", selected: false });
  const attached = new WizardTerminal();
  attached.consume(term.renderAnsi());
  assert.deepEqual(attached.view(), term.view());
});

const input: QoderWizardInput = {
  command: process.execPath, cwd: process.cwd(), configDir: process.cwd(), homeDir: process.cwd(),
  baseUrl: "http://127.0.0.1:18321/v1", model: "fixture", keyId: "fixture-key", verify: true,
};
function fixture(state: "direct" | "rejected", login = false) {
  const actions: string[] = [], key = Buffer.from("secret-fixture");
  const screens = ["qoder>", "\x1b[7mCustom", "\x1b[7mAdd custom model…", "\x1b[7mOpenAI"];
  if (login) screens.unshift("Login required");
  const driver: QoderWizardDriver = {
    async preflight() { return true; },
    async open({ env }) { actions.push("open:" + Object.keys(env).sort().join(",")); },
    async screen(testScreen) {
      const terminal = new WizardTerminal();
      terminal.consume(screens.shift() ?? "");
      assert.ok(testScreen(terminal));
      return terminal;
    },
    async input() {},
    async showLogin() { actions.push("login"); },
    async confirmIdentity() { return true; },
    async proveLocalForm() { actions.push("prove"); return state; },
    async enablePrivateMode() { actions.push("private"); return true; },
    async getKey() { actions.push("key"); return key; },
    async submitOnce(secret, _signal, redact) {
      actions.push("submit");
      assert.equal(secret, key);
      assert.equal(redact("echo: secr"), "echo: ");
      assert.equal(redact("et-fix"), "");
      assert.equal(redact("ture, next prompt"), "[redacted], next prompt");
      throw new Error("lost after submit");
    },
    async restartAndRead() { actions.push("read"); return "saved"; },
    async probe() { actions.push("probe"); return false; },
    async handover() { actions.push("handover"); },
    async close() { actions.push("close"); },
  };
  return { driver, actions, key };
}

test("Qoder rejects destination before reading key and restarts before reporting a lost submit saved", async () => {
  const rejected = fixture("rejected");
  assert.equal((await runQoderWizard("cn", input, rejected.driver)).state, "blocked");
  assert.deepEqual(rejected.actions, ["open:HOME,QODERCN_CONFIG_DIR", "prove", "close"]);
  const accepted = fixture("direct");
  const result = await runQoderWizard("global", input, accepted.driver);
  assert.equal(result.state, "saved");
  assert.deepEqual(accepted.actions, ["open:HOME,QODER_CONFIG_DIR", "prove", "private", "key", "submit", "read", "probe", "close"]);
  assert.ok(accepted.key.every(byte => byte === 0));
});

test("gateway adapter flow waits for login and reports a guarded abort or a verified save", async () => {
  const options = { modelId: input.model, baseUrl: input.baseUrl, entryPath: input.command };
  const blocked = fixture("rejected", true);
  const abort = await configureQoderGateway("cn", options, input.configDir, blocked.driver);
  assert.equal(abort.errorCode, "LOOPBACK_ABORT");
  assert.deepEqual(blocked.actions, ["open:HOME,QODERCN_CONFIG_DIR", "login", "prove", "close"]);
  const accepted = fixture("direct", true);
  const saved = await configureQoderGateway("global", options, input.configDir, accepted.driver);
  assert.equal(saved.saved, true);
  assert.ok(saved.stages.some(stage => stage.stage === "login" && stage.status === "done"));
  assert.ok(accepted.key.every(byte => byte === 0));
});
