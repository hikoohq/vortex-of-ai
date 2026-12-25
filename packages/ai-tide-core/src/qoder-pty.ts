import { homedir, tmpdir } from "node:os";
import { createServer, type Socket } from "node:net";
import { existsSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { HarnessConfigureGatewayResult } from "@hikoo-core/ai-law-contracts";
import type { GatewayConfigureOptions } from "./adapter-rpc.js";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { buildIsolatedEnv, isExecutableFile, runProcess, spawnOwned, stopOwned } from "./process.js";
import { unpackedPath } from "./storage.js";
import { qoderWizardLabels, runQoderWizard, selectQoderOption, type QoderWizardDriver, type QoderWizardStage } from "./qoder-wizard.js";
import { WizardTerminal } from "./wizard-terminal.js";

type Launch = Parameters<QoderWizardDriver["open"]>[0];
const permits = new Map<string, { binding: string; expires: number }>();
const handovers = new Set<() => Promise<void>>();
export const hasQoderHandover = () => handovers.size > 0;
export async function closeQoderHandovers() {
  await Promise.allSettled([...handovers].map(close => close()));
}
const rejected = /(?:cloud proxy|云端中转|loopback.+(?:blocked|denied)|拒绝回环)/i;
const inputLabels = {
  base: /^(?:base url|api base url|基础地址|接口地址)\s*[:：>]\s*$/i,
  model: /^(?:model id|model identifier|模型 ID|模型标识)\s*[:：>]\s*$/i,
  key: /^(?:api key|api 密钥|密钥)\s*[:：>]\s*$/i,
};
const completed = /^(?:model saved|custom model saved|saved successfully|模型已保存|保存成功)\b|^(?:模型已保存|保存成功)$/i;
const authRejected = /(?:\b401\b|invalid (?:api )?(?:key|credential)|unauthorized|凭据无效|密钥无效|鉴权失败)/i;
const rendered = (term: WizardTerminal) => term.view().flatMap(row => row ? [row.text] : []);
const includes = (term: WizardTerminal, pattern: RegExp) => rendered(term).some(line => pattern.test(line));
export function resolveQoderPtyHelper(entry = process.argv[1] ?? ""): string {
  if (basename(entry) !== "module-worker.mjs") {
    return fileURLToPath(new URL("../../ai-throne-runtime/dist/hikoo-pty-helper", import.meta.url));
  }
  const contents = /^(.*[/\\]Contents)[/\\]Resources[/\\]app\.asar(?:\.unpacked)?[/\\]/.exec(entry)?.[1];
  const external = contents && join(contents, "Helpers", "hikoo-pty-helper");
  return external && existsSync(external) ? external : unpackedPath(join(dirname(entry), "hikoo-pty-helper"));
}
const ptyHelper = resolveQoderPtyHelper();

type AttachTerminal = (options: { socketPath: string; scriptPath: string; signal?: AbortSignal }) => Promise<void>;
type TerminalBridge = { client?: Socket; detach(): Promise<void> };
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const openTerminal: AttachTerminal = async ({ scriptPath, signal }) => {
  const result = await runProcess("/usr/bin/open", ["-a", "Terminal", scriptPath], { signal, timeoutMs: 5000 });
  if (result.code !== 0) throw new Error("Could not present the Qoder terminal.");
};

function privatePty(options: GatewayConfigureOptions, attachTerminal: AttachTerminal): QoderWizardDriver {
  let child: Awaited<ReturnType<typeof spawnOwned>> | undefined;
  let term = new WizardTerminal(40, 100), ended = false;
  let redact = (chunk: string) => chunk, launch: Launch | undefined, privateMode = false;
  const listeners = new Set<() => void>();
  let bridge: TerminalBridge | undefined;

  const detach = async () => {
    const active = bridge;
    bridge = undefined;
    await active?.detach();
  };

  const attach = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (ended || !child?.stdin?.writable || privateMode) throw new Error("PTY handover unavailable.");
    if (bridge) return;
    const directory = await mkdtemp(join(tmpdir(), "hikoo-q-"));
    const socketPath = join(directory, "tty"), scriptPath = join(directory, "Qoder.command");
    const onExit = () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* Process finalization. */ } };
    const server = createServer(socket => {
      if (bridge !== active || ended || privateMode || active.client) { socket.destroy(); return; }
      active.client = socket;
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        if (active.client === socket) active.client = undefined;
        if (handovers.has(close)) void close().catch(() => undefined);
      });
      socket.on("data", data => {
        const input = child?.stdin;
        if (bridge !== active || privateMode || !input?.writable) return;
        if (!input.write(data)) {
          socket.pause();
          input.once("drain", () => { if (bridge === active && !socket.destroyed) socket.resume(); });
        }
      });
      socket.write(term.renderAnsi());
    });
    const active: TerminalBridge = {
      async detach() {
        active.client?.destroy();
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
        try { await rm(directory, { recursive: true, force: true }); }
        finally { process.off("exit", onExit); }
      },
    };
    bridge = active;
    process.once("exit", onExit);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          server.off("error", reject);
          server.on("error", () => { if (bridge === active) void detach().catch(() => undefined); });
          resolve();
        });
      });
      await chmod(socketPath, 0o600);
      await writeFile(scriptPath, "#!/bin/sh\n" +
        "state=$(/bin/stty -g) || exit 1\n" +
        "trap '/bin/stty \"$state\"' EXIT\n" +
        "trap 'exit 0' HUP INT TERM\n" +
        "/bin/stty raw -echo || exit 1\n" +
        "/usr/bin/nc -U " + shellQuote(socketPath) + "\n", { mode: 0o700 });
      signal?.throwIfAborted();
      if (bridge !== active) throw new Error("PTY handover expired.");
      await attachTerminal({ scriptPath, socketPath, signal });
    } catch (error) {
      if (bridge === active) await detach();
      else await active.detach();
      throw error;
    }
  };

  const close = async () => {
    handovers.delete(close);
    try { await detach(); }
    finally {
      if (child) await stopOwned(child);
      child = undefined;
      term = new WizardTerminal(40, 100);
      redact = chunk => chunk;
    }
  };
  const send = async (value: string | Buffer, signal: AbortSignal) => {
    signal.throwIfAborted();
    const input = child?.stdin;
    if (!input?.writable || ended) throw new Error("PTY input unavailable.");
    await new Promise<void>((resolve, reject) => input.write(value, error => error ? reject(error) : resolve()));
  };
  const line = async (value: string | Buffer, signal: AbortSignal) => {
    await send(value, signal);
    await send("\r", signal);
  };
  const driver: QoderWizardDriver = {
    async preflight() { return process.platform === "darwin" && await isExecutableFile("/usr/bin/script"); },
    async open({ command, args, cwd, env }, signal) {
      signal.throwIfAborted();
      launch = { command, args, cwd, env };
      ended = false;
      // BSD script needs a terminal on stdin. Reuse the host's private PTY bridge
      // without attaching the resulting stream to the host recorder or event bus.
      child = await spawnOwned(ptyHelper, ["100", "40", "3", "--", "/usr/bin/script", "-q", "/dev/null", command, ...args], {
        cwd, env: buildIsolatedEnv(process.env, { ...env, TERM: "xterm-256color" }), stdio: ["pipe", "pipe", "ignore", "pipe"],
      });
      child.stdin?.on("error", () => undefined);
      const decoder = new StringDecoder("utf8");
      child.stdout?.on("data", (chunk: Buffer) => {
        term.consume(redact(decoder.write(chunk)));
        if (!privateMode && bridge?.client?.writable && !bridge.client.write(chunk) && bridge.client.writableLength > 128 * 1024)
          bridge.client.destroy();
        for (const next of listeners) next();
      });
      child.on("exit", () => {
        ended = true;
        for (const next of listeners) next();
      });
      const running = child;
      child.once("close", () => {
        if (child !== running) return;
        handovers.delete(close);
        void detach().catch(() => undefined);
      });
    },
    async screen(test, signal) {
      signal.throwIfAborted();
      if (test(term)) return term;
      return new Promise<WizardTerminal>((resolve, reject) => {
        const abort = () => { cleanup(); reject(new Error("PTY observation ended.")); };
        const cleanup = () => {
          listeners.delete(check);
          signal.removeEventListener("abort", abort);
        };
        const check = () => {
          if (ended || signal.aborted) abort();
          else if (test(term)) { cleanup(); resolve(term); }
        };
        listeners.add(check);
        signal.addEventListener("abort", abort, { once: true });
        check();
      });
    },
    async input(value, signal) {
      await send(value, signal);
    },
    async showLogin(signal) { await attach(signal); },
    async confirmIdentity(signal) {
      signal.throwIfAborted();
      await detach();
      return !ended;
    },
    async proveLocalForm(model, signal) {
      const remaining = new Set<"base" | "model">(["base", "model"]);
      const current = () => rendered(term).at(-1) ?? "";
      while (remaining.size) {
        await driver.screen(view => includes(view, rejected) || inputLabels.key.test(current())
          || [...remaining].some(field => inputLabels[field].test(current())), signal);
        if (includes(term, rejected)) return "rejected";
        const field = [...remaining].find(candidate => inputLabels[candidate].test(current()));
        if (!field) return "unknown";
        remaining.delete(field);
        await line(field === "base" ? model.baseUrl : model.model, signal);
      }
      await driver.screen(view => includes(view, rejected) || inputLabels.key.test(current()), signal);
      if (includes(term, rejected)) return "rejected";
      if (options.phase === "commit") return "direct";
      if (options.phase !== "probe" || !options.probeToken) return "unknown";
      await line(options.probeToken, signal);
      await driver.screen(view => includes(view, rejected) || includes(view, authRejected) || includes(view, completed), signal);
      return includes(term, rejected) ? "rejected" : includes(term, authRejected) ? "direct" : "unknown";
    },
    async enablePrivateMode() {
      await detach();
      privateMode = options.phase === "commit" && !ended && !bridge;
      return privateMode;
    },
    async getKey() { return Buffer.alloc(0); },
    async submitOnce(key, signal, mask) {
      if (!privateMode || !inputLabels.key.test(rendered(term).at(-1) ?? "")) throw new Error("Credential field unavailable.");
      redact = mask;
      await line(key, signal);
      await driver.screen(view => includes(view, completed) || includes(view, authRejected) || includes(view, rejected), signal);
    },
    async restartAndRead(model, signal) {
      if (!launch) return "unknown";
      await close();
      await driver.open(launch, signal);
      await driver.screen(view => includes(view, qoderWizardLabels.main) || includes(view, qoderWizardLabels.login), signal);
      if (includes(term, qoderWizardLabels.login)) return "unknown";
      await line("/model", signal);
      const custom = qoderWizardLabels.custom;
      await driver.screen(view => rendered(view).some(text => custom.test(text.replace(/^[›❯>]\s*/, ""))), signal);
      if (!await selectQoderOption(term, custom, driver, signal)) return "unknown";
      await driver.screen(view => includes(view, qoderWizardLabels.add), signal);
      return rendered(term).some(text => text.replace(/^[›❯>]\s*/, "") === model.model) ? "saved" : "absent";
    },
    async handover() {
      await attach();
      if (ended || !bridge) throw new Error("Qoder terminal ended before handover.");
      handovers.add(close);
    },
    close,
  };
  return driver;
}

export async function configureQoderGateway(
  region: "global" | "cn", options: GatewayConfigureOptions, configDir: string, driver?: QoderWizardDriver,
  attachTerminal: AttachTerminal = openTerminal,
): Promise<HarnessConfigureGatewayResult> {
  const command = options.entryPath;
  const unavailable: HarnessConfigureGatewayResult = { ok: false, saved: false, stage: "preflight", stages: [], errorCode: "DRIVER_UNAVAILABLE" };
  if (!command || !isAbsolute(command) || (!driver && (process.platform !== "darwin" ||
      !await isExecutableFile(command) || !await isExecutableFile("/usr/bin/script") || !await isExecutableFile(ptyHelper)))) return unavailable;
  if (options.protocol && options.protocol !== "openai-chat") {
    return { ...unavailable, errorCode: "UNSUPPORTED" };
  }
  const now = Date.now();
  for (const [token, permit] of permits) if (permit.expires <= now) permits.delete(token);
  const token = options.probeToken;
  const binding = JSON.stringify([region, await realpath(configDir).catch(() => configDir), command, options.baseUrl, options.modelId, options.protocol ?? "openai-chat"]);
  if (!driver || options.phase) {
    if (!token || !/^hikoo-loopback-probe-[a-f0-9]{24}$/.test(token) ||
        (options.phase === "probe" ? options.apiKey !== undefined :
          options.phase !== "commit" || !options.apiKey || permits.get(token)?.binding !== binding)) {
      return { ...unavailable, errorCode: "LOOPBACK_ABORT" };
    }
    if (options.phase === "commit") permits.delete(token);
  }
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const stages: QoderWizardStage[] = [];
  const selected = driver ?? privatePty(options, attachTerminal);
  const defaultTimeoutMs = options.phase === "commit" ? 90_000 : 660_000;
  const timeout = AbortSignal.timeout(Math.max(1000, Math.min(660_000,
    Number.isFinite(options.timeoutMs) ? options.timeoutMs! : defaultTimeoutMs)));
  const result = await runQoderWizard(region, {
    command, configDir, homeDir: homedir(), cwd: configDir, baseUrl: options.baseUrl, model: options.modelId,
    keyId: token ?? options.modelId, phase: options.phase, verify: false, signal: timeout,
  }, {
    ...selected,
    async getKey(_keyId, signal) {
      signal.throwIfAborted();
      return options.apiKey ? Buffer.from(options.apiKey, "ascii") : selected.getKey(_keyId, signal);
    },
  }, stage => { if (!stages.includes(stage)) stages.push(stage); });
  const saved = result.state === "saved" || result.state === "connected";
  const probed = result.state === "probed";
  if (probed && token) permits.set(token, { binding, expires: Date.now() + 45_000 });
  const requiresLogin = result.stage === "login" && !saved;
  const errorCode = requiresLogin ? "LOGIN_REQUIRED" as const
    : result.stage === "destination" && result.state === "blocked" ? "LOOPBACK_ABORT" as const
      : "FAILED" as const;
  return { ok: saved || probed, saved, stage: result.stage,
    stages: stages.map(stage => ({ stage, status: stage === "cleanup" || saved || probed || stage !== result.stage ? "done"
      : requiresLogin ? "waiting-login" : result.state === "blocked" ? "aborted" : "failed" })),
    ...(requiresLogin && { requiresLogin }), ...(!saved && !probed && { errorCode }) };
}
