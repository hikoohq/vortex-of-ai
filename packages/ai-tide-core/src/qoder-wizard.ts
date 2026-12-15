import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { TerminalCredentialRedactor, WizardTerminal } from "./wizard-terminal.js";

export type QoderWizardStage = "preflight" | "login" | "navigate" | "destination" | "readback" | "verify" | "cleanup";
export interface QoderWizardResult {
  state: "saved" | "connected" | "probed" | "handover" | "blocked" | "unknown" | "cancelled";
  stage: QoderWizardStage;
}

export interface QoderWizardInput {
  command: string;
  configDir: string;
  homeDir: string;
  cwd: string;
  baseUrl: string;
  model: string;
  keyId: string;
  verify: boolean;
  phase?: "probe" | "commit";
  signal?: AbortSignal;
}

type Model = Pick<QoderWizardInput, "baseUrl" | "model">;
type TerminalInput = "/model" | "\r" | "\x1b[A" | "\x1b[B";
type Readback = "saved" | "absent" | "conflict" | "unknown";

/** Terminal belongs to the caller. Its private mode disables raw output, input recording and screenshots. */
export interface QoderWizardDriver {
  preflight(input: QoderWizardInput, signal: AbortSignal): Promise<boolean>;
  open(options: { command: string; args: string[]; cwd: string; env: Record<string, string> }, signal: AbortSignal): Promise<void>;
  screen(test: (terminal: WizardTerminal) => boolean, signal: AbortSignal): Promise<WizardTerminal>;
  input(key: TerminalInput, signal: AbortSignal): Promise<void>;
  showLogin(signal: AbortSignal): Promise<void>;
  confirmIdentity(signal: AbortSignal): Promise<boolean>;
  proveLocalForm(model: Model, signal: AbortSignal): Promise<"direct" | "rejected" | "unknown">;
  enablePrivateMode(signal: AbortSignal): Promise<boolean>;
  getKey(keyId: string, signal: AbortSignal): Promise<Buffer>;
  submitOnce(key: Buffer, signal: AbortSignal, redact: (chunk: string) => string): Promise<void>;
  restartAndRead(model: Model, signal: AbortSignal): Promise<Readback>;
  probe?(keyId: string, model: Model, signal: AbortSignal): Promise<boolean>;
  handover(): Promise<void>;
  close(): Promise<void>;
}

const active = new Map<string, { job: string; result: Promise<QoderWizardResult> }>();
export const qoderWizardLabels = {
  main: /^(?:qoder>|输入消息|type a message)$/i,
  login: /^(?:sign in|log in|login required|请先登录)$/i,
  custom: /^(?:custom|自定义)$/i,
  add: /^(?:add custom model(?:…|\.\.\.)?|添加自定义模型)$/i,
  provider: /^(?:openai(?:[- ]compatible)?|openai 兼容)$/i,
};

function validModel({ baseUrl, model }: Model) {
  const url = URL.parse(baseUrl);
  return !!url && url.protocol === "http:" && url.hostname === "127.0.0.1" &&
    !!url.port && url.pathname === "/v1" && !url.username && !url.password && !url.search && !url.hash &&
    model.trim() === model && !!model && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(model);
}

export async function selectQoderOption(terminal: WizardTerminal, label: RegExp, driver: QoderWizardDriver, signal: AbortSignal) {
  let rows = terminal.view();
  const matches = () => rows.flatMap((row, index) => row && label.test(row.text.replace(/^[›❯>]\s*/, "")) ? [index] : []);
  const focused = () => rows.flatMap((row, index) => row && (row.selected || /^[›❯>]\s/.test(row.text)) ? [index] : []);
  for (let step = 0; step < 20; step++) {
    const targets = matches(), selected = focused();
    if (targets.length !== 1 || selected.length !== 1) return false;
    if (targets[0] === selected[0]) {
      signal.throwIfAborted();
      await driver.input("\r", signal);
      return true;
    }
    const previous = selected[0];
    await driver.input(targets[0] < previous ? "\x1b[A" : "\x1b[B", signal);
    rows = (await driver.screen(screen => screen.view().some((row, index) =>
      row && index !== previous && (row.selected || /^[›❯>]\s/.test(row.text))), signal)).view();
  }
  return false;
}

export async function runQoderWizard(region: "global" | "cn", input: QoderWizardInput, driver: QoderWizardDriver,
  progress: (stage: QoderWizardStage) => void = () => undefined): Promise<QoderWizardResult> {
  if (![input.command, input.configDir, input.homeDir, input.cwd].every(isAbsolute) || !validModel(input))
    return { state: "blocked", stage: "preflight" };
  const profile = await realpath(input.configDir).catch(() => resolve(input.configDir));
  const lock = JSON.stringify([region, profile]), job = JSON.stringify([lock, input.model, input.baseUrl]);
  const request = JSON.stringify([job, input.keyId, input.verify, input.phase]);
  const current = active.get(lock);
  if (current) return current.job === request ? current.result : { state: "blocked", stage: "preflight" };
  const result = execute();
  active.set(lock, { job: request, result });
  try { return await result; }
  finally { active.delete(lock); }

  async function execute(): Promise<QoderWizardResult> {
    let stage: QoderWizardStage = "preflight", opened = false, transferred = false, sensitive = false;
    const labels = qoderWizardLabels;
    const budget = (next: QoderWizardStage, milliseconds: number) => {
      stage = next;
      progress(next);
      const timeout = AbortSignal.timeout(milliseconds);
      const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
      signal.throwIfAborted();
      return signal;
    };
    const stop = async (state: QoderWizardResult["state"]): Promise<QoderWizardResult> => {
      if (opened && !sensitive && state === "handover") {
        try {
          await driver.handover();
          transferred = true;
        } catch {
          return { state: stage === "login" ? "handover" : "blocked", stage };
        }
      }
      return { state, stage };
    };
    const saved = async () => {
      let connected = false;
      if (input.verify && driver.probe && !input.signal?.aborted) {
        try { connected = await driver.probe(input.keyId, input, budget("verify", 15_000)); } catch { /* Saved state survives a failed probe. */ }
      }
      return await stop(connected ? "connected" : "saved");
    };
    try {
      const start = budget("preflight", 20_000);
      if (!await driver.preflight(input, start)) return await stop("blocked");
      const envKey = region === "cn" ? "QODERCN_CONFIG_DIR" : "QODER_CONFIG_DIR";
      opened = true;
      await driver.open({ command: input.command, args: ["--config-dir", profile], cwd: input.cwd,
        env: { HOME: input.homeDir, [envKey]: profile } }, start);
      const matches = (screen: WizardTerminal, label: RegExp) => screen.view().some(row => row && label.test(row.text));
      const main = await driver.screen(screen => matches(screen, labels.main) || matches(screen, labels.login), start);
      if (matches(main, labels.login)) {
        const login = budget("login", 600_000);
        await driver.showLogin(login);
        await driver.screen(screen => matches(screen, labels.main) && !matches(screen, labels.login), login);
      }
      const navigation = budget("navigate", 15_000);
      if (!await driver.confirmIdentity(navigation)) return await stop("handover");
      await driver.input("/model", navigation);
      await driver.input("\r", navigation);
      for (const label of [labels.custom, labels.add, labels.provider]) {
        const screen = await driver.screen(view => view.view().some(row => row && label.test(row.text.replace(/^[›❯>]\s*/, ""))), navigation);
        if (label === labels.add && screen.view().some(row => row && row.text.replace(/^[›❯>]\s*/, "") === input.model))
          return await stop("blocked");
        if (!await selectQoderOption(screen, label, driver, navigation)) return await stop("handover");
      }
      const destination = budget("destination", 15_000);
      if (await driver.proveLocalForm(input, destination) !== "direct") return await stop("blocked");
      if (input.phase === "probe") return await stop("probed");
      if (!await driver.enablePrivateMode(destination)) return await stop("blocked");
      sensitive = true;
      destination.throwIfAborted();
      const key = await driver.getKey(input.keyId, destination);
      try {
        if (!key.length || key.some(byte => byte < 0x21 || byte > 0x7e)) return await stop("blocked");
        destination.throwIfAborted();
        const echo = new TerminalCredentialRedactor(key.toString("ascii"));
        try { await driver.submitOnce(key, budget("readback", 60_000), chunk => echo.consume(chunk)); }
        catch { /* Read back before deciding. */ }
      } finally {
        key.fill(0);
      }
      const readback = await driver.restartAndRead(input, budget("readback", 20_000));
      if (readback !== "saved") return await stop("unknown");
      return await saved();
    } catch {
      if (input.signal?.aborted) return await stop("cancelled");
      return await stop(sensitive ? "unknown" : opened ? "handover" : "blocked");
    } finally {
      if (opened && !transferred) await driver.close().catch(() => undefined);
      progress("cleanup");
    }
  }
}
