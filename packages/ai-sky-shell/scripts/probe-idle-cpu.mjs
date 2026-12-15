import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SHELL_BOOKMARK_PAGE_IDS } from "@hikoo-core/ai-law-contracts";

const { values } = parseArgs({ options: {
  home: { type: "string" }, "private-home": { type: "string" },
  electron: { type: "string" }, entry: { type: "string" },
} });
if (!values.home) throw new Error("Pass --home pointing to an isolated Hikoo profile with the candidate plugins installed.");
const home = resolve(values.home), privateHome = resolve(values["private-home"] ?? `${home}-private`);
const electron = values.electron ?? createRequire(import.meta.url)("electron");
const entry = values.entry ?? fileURLToPath(new URL("../desktop", import.meta.url));
const bookmarks = SHELL_BOOKMARK_PAGE_IDS.filter(id => id !== "feedback");
const chat = "written-chat";
const origin = "vortex://app/";

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function until(read, label) {
  const deadline = Date.now() + 16_000;
  do {
    const value = await read();
    if (value) return value;
    await delay(120);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const open = Promise.withResolvers();
  ws.addEventListener("open", open.resolve, { once: true });
  ws.addEventListener("error", () => open.reject(new Error("Could not connect to Electron CDP.")), { once: true });
  await open.promise;
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const response = JSON.parse(data);
    pending.get(response.id)?.(response);
  });
  const call = (method, params = {}) => new Promise((done, reject) => {
    const request = ++id;
    const timeout = setTimeout(() => {
      pending.delete(request);
      reject(new Error(`CDP timed out on ${method}`));
    }, 6000);
    pending.set(request, ({ result, error }) => {
      clearTimeout(timeout);
      pending.delete(request);
      if (error) reject(new Error(error.message)); else done(result);
    });
    ws.send(JSON.stringify({ id: request, method, params }));
  });
  return {
    call,
    async evaluate(expression) {
      const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    close: () => ws.close(),
  };
}

function processTimes(rootPid) {
  const lines = execFileSync("ps", ["-ww", "-axo", "pid=,ppid=,time=,command="], { encoding: "utf8" });
  const rows = [];
  for (const line of lines.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, parent, time, command] = match;
    const seconds = time.split(":").reduce((left, right) => left * 60 + Number(right), 0);
    rows.push({ pid: Number(pid), parent: Number(parent), seconds,
      type: /--type=([\w-]+)/.exec(command)?.[1] ?? (Number(pid) === rootPid ? "browser" : "other") });
  }
  const owners = new Set([rootPid]);
  for (let count = 0; owners.size !== count;) {
    count = owners.size;
    for (const row of rows) if (owners.has(row.parent)) owners.add(row.pid);
  }
  return rows.filter(row => owners.has(row.pid));
}

async function measureCpu(pid) {
  const started = performance.now();
  const previous = new Map(processTimes(pid).map(row => [row.pid, row]));
  const usage = new Map();
  for (;;) {
    const wait = 20_000 - (performance.now() - started);
    if (wait <= 0) break;
    await delay(Math.min(1000, wait));
    for (const row of processTimes(pid)) {
      const before = previous.get(row.pid)?.seconds ?? 0;
      const total = (usage.get(row.pid)?.seconds ?? 0) + Math.max(0, row.seconds - before);
      usage.set(row.pid, { ...row, seconds: total });
      previous.set(row.pid, row);
    }
  }
  const seconds = (performance.now() - started) / 1000;
  const processes = [...usage.values()].map(row => ({ pid: row.pid, type: row.type, percent: 100 * row.seconds / seconds }))
    .sort((a, b) => b.percent - a.percent);
  return { seconds, processes };
}

const port = await freePort();
const child = spawn(electron, [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", entry], {
  env: { ...process.env, HIKOO_HOME: home, HIKOO_PRIVATE_HOME: privateHome }, stdio: ["ignore", "ignore", "inherit"],
});
const exited = new Promise(done => { child.once("exit", done); child.once("error", done); });
const targets = () => fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })
  .then(response => response.json()).catch(() => []);
let host;
try {
  const target = await until(async () => (await targets()).find(page => page.type === "page" && page.url === origin), "the Hikoo host");
  host = await connect(target);
  const visited = [];
  for (const id of [...bookmarks, chat]) {
    const selector = JSON.stringify(`[data-page-id="${id}"]`);
    const pos = await until(() => host.evaluate(`(() => {
      const button = document.querySelector(${selector}), r = button?.getBoundingClientRect();
      return r?.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`), id);
    const click = { ...pos, button: "left", clickCount: 1 };
    await host.call("Input.dispatchMouseEvent", { type: "mousePressed", ...click });
    await host.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...click });
    await until(() => host.evaluate(`(() => {
      const button = document.querySelector(${selector});
      const panel = document.getElementById(button?.getAttribute("aria-controls"));
      return button?.getAttribute("aria-selected") === "true" && panel && !panel.hidden &&
        document.getElementById("work-area")?.inert === false;
    })()`), `${id} to settle`);
    const plugin = id.startsWith("plugin-hikoo-") ? id.replace(/^plugin-hikoo-/, "hikoo.") :
      id.startsWith("written-") ? "hikoo.as-ai-has-written" : null;
    if (plugin) {
      await until(async () => (await targets()).some(page => page.type === "page" && page.url.startsWith(`vortex://${plugin}/`)), `${plugin} to mount`);
    }
    if (!visited.includes(id)) visited.push(id);
  }
  await delay(10_000);
  const { seconds, processes } = await measureCpu(child.pid);
  const renderers = processes.filter(row => row.type === "renderer");
  const gpus = processes.filter(row => row.type === "gpu-process");
  const sum = rows => rows.reduce((total, row) => total + row.percent, 0);
  const rendererPeak = Math.max(0, ...renderers.map(row => row.percent));
  const gpu = sum(gpus);
  const animations = [];
  for (const page of (await targets()).filter(target => target.type === "page" && target.url.startsWith("vortex://"))) {
    const session = await connect(page);
    try {
      const live = await session.evaluate(`document.getAnimations().map(a => ({
        name: a.animationName ?? a.transitionProperty ?? a.constructor.name,
        state: a.playState, target: a.effect?.target?.className?.toString(),
      }))`);
      animations.push({ page: page.url.split(/[?#]/, 1)[0], count: live.length, live });
    } finally { session.close(); }
  }
  const pass = !!renderers.length && !!gpus.length && rendererPeak <= 1 && gpu <= 3;
  console.log(JSON.stringify({ pass, visited, warmupSeconds: 10, seconds, rendererTotal: sum(renderers), rendererPeak, gpu,
    renderers, gpus, animations, ...(pass ? {} : { top3: processes.slice(0, 3) }) }, null, 2));
  if (!pass) process.exitCode = 1;
} finally {
  host?.close();
  child.kill();
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
