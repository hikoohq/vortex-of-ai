import { randomUUID } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { homedir, release } from "node:os";
import { basename, join } from "node:path";
import type { BrowserWindow, Dialog, Shell } from "electron";
import {
  DEFAULT_UI_PREFERENCES, FEEDBACK_CATEGORIES, SHELL_BOOKMARK_PAGE_IDS, invalidArgument, isVortexError, normalizeLegacyBookmarkPageId,
  type FeedbackAttachmentInput, type FeedbackDiagnostics, type FeedbackEndpointStatus, type FeedbackExportResult,
  type FeedbackOriginPageId, type FeedbackPickImagesResult, type FeedbackSubmitFailure, type FeedbackSubmitRequest,
  type FeedbackSubmitResult, type FeedbackSubmitSuccess, type NetworkEgressEndpoint, type SecretaryFeedbackSubmitParams, type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { redactLogText, hikooEnv } from "@hikoo-core/ai-tide-core";
import { openProxyConnection } from "@hikoo-core/ai-tide-core/net";
import type { SkyThrone } from "./plugin-page.js";

const OFFICIAL_FEEDBACK_API_URL = "https://hikoohq.com";
const hostCaller = { callerKind: "host", callerId: "host", windowKind: "host" } as const;
const maxAttachmentBytes = 5 * 1024 * 1024;
const maxAttachments = 4;
const maxDiagnosticsPreviews = 8;
const timeoutMs = 15_000;
const attachmentExtensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;
type ImageMime = FeedbackAttachmentInput["mimeType"];
type FeedbackRequest = ReturnType<typeof validateFeedback>;

export function feedbackOriginPageId(value: unknown): FeedbackOriginPageId {
  if (value === "catalog") return value;
  const normalized = typeof value === "string" ? normalizeLegacyBookmarkPageId(value) : undefined;
  return SHELL_BOOKMARK_PAGE_IDS.find(id => id === normalized) ?? "unknown";
}

const isLoopbackHttpHost = (host: string) => host === "localhost" || host === "127.0.0.1";

export function resolveFeedbackEndpoint(env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const address = env.HIKOO_FEEDBACK_ENDPOINT?.trim() || env.HIKOO_FEEDBACK_API_URL?.trim() || OFFICIAL_FEEDBACK_API_URL;
  try {
    const url = new URL(address);
    if (url.username || url.password || url.search || url.hash) return;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHttpHost(url.hostname))) return;
    url.pathname = url.pathname.replace(/\/+$/, "") + "/api/feedback";
    return url;
  } catch { return; }
}

export function redactFeedbackText(text: string): string {
  let safe = redactLogText(text);
  const paths = [
    { path: hikooEnv.privateHome, replacement: "<hikoo-private>" },
    { path: hikooEnv.home, replacement: "<hikoo-home>" },
    { path: homedir(), replacement: "~" },
  ];
  paths.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
  for (const { path, replacement } of paths) {
    if (!path) continue;
    const pattern = path.replace(/[\\/]+$/, "").split(/[\\/]+/)
      .map(part => part.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("[\\\\/]+");
    if (!pattern) continue;
    safe = safe.replace(new RegExp(pattern + "(?=$|[^\\w.-])", "gi"), replacement);
  }
  return safe
    .replace(/\b[A-Z]:[\\/]+Users[\\/]+[^\\/\s:"']+|\/(?:Users|home)\/[^/\s:"'\\]+/gi, "~")
    .replace(/\b(?:Bearer|Basic)[ \t]+[\w.~+\/=-]+/gi, "[REDACTED]")
    .replace(/\b(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]+/g, "[REDACTED]")
    .replace(/\beyJ[\w-]*\.[\w-]+\.[\w-]+/g, "[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .replace(/(?<![\w+])(?:\+[1-9](?:[ \t().-]*\d){6,14}|(?:\([2-9]\d{2}\)|[2-9]\d{2})[ .-]\d{3}[ .-]\d{4}|1[3-9]\d{9})(?!\d)/g, "[REDACTED_PHONE]");
}

export function sanitizeFeedbackLogLine(line: string): string {
  return redactFeedbackText(line)
    .replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ")
    .slice(0, 300).replace(/[\uD800-\uDBFF]$/, "");
}

const shellLogTailBytes = 128 * 1024;
const lifecycleEvents = [
  /^(?:(?:host window|window [\w.-]+) )?(?:renderer gone:|window unresponsive\b|reload requested while unresponsive\b|window responsive again\b)/,
  /^embedded view [\w.-]+ (?:gone|unresponsive|responsive)\b/,
  /^(?:[\w-]+ )?process gone:/,
  /^main thread blocked for \d+ ms\b/,
  /^view reclaimed:/,
  /^(?:render-process-gone|child-process-gone|main-loop-stall|longtask-summary|capture-timeout|mount-timeout|view-reclaimed|daemon-reconnect)(?=$|[ :])/,
];

export function extractRecentShellEvents(rawLog: string): string[] {
  const events = rawLog.split(/\r?\n/).filter(line => {
    if (line.includes(" console:")) return false;
    const event = /^(?:\S+ \[(?:INFO|WARN|ERROR)\] )?\[shell\] (.*)$/.exec(line)?.[1];
    return event !== undefined && lifecycleEvents.some(pattern => pattern.test(event));
  }).slice(-40).map(sanitizeFeedbackLogLine);
  while (Buffer.byteLength(JSON.stringify(events)) > 8 * 1024) events.shift();
  return events;
}

async function readRecentShellEvents(path?: string): Promise<string[]> {
  if (!path) return [];
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const start = Math.max(0, size - shellLogTailBytes);
      const tail = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(tail, 0, tail.length, start);
      const text = tail.toString("utf8", 0, bytesRead);
      const firstBreak = text.indexOf("\n");
      return extractRecentShellEvents(start === 0 ? text : firstBreak < 0 ? "" : text.slice(firstBreak + 1));
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}

const pngHeader = Buffer.from("89504e470d0a1a0a", "hex");

function imageMime(data: Buffer): ImageMime | undefined {
  if (data.subarray(0, 8).equals(pngHeader)) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 14) === "WEBPVP") return "image/webp";
}

const imageTooLarge = () => invalidArgument("Each image must be at most 5 MiB.", { code: "PAYLOAD_TOO_LARGE" });
const invalidImage = () => invalidArgument("Expected a PNG, JPEG, or WebP image matching its declared type.");

function decodeAttachment(input: FeedbackAttachmentInput, index: number) {
  const mime = input?.mimeType;
  if (typeof mime !== "string" || !Object.hasOwn(attachmentExtensions, mime) || typeof input.dataUrl !== "string")
    throw invalidImage();
  const prefix = "data:" + mime + ";base64,";
  if (!input.dataUrl.startsWith(prefix)) throw invalidImage();
  if (input.dataUrl.length - prefix.length > Math.ceil(maxAttachmentBytes / 3) * 4) throw imageTooLarge();
  const encoded = input.dataUrl.slice(prefix.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) throw invalidImage();
  const data = Buffer.from(encoded, "base64");
  if (data.length > maxAttachmentBytes) throw imageTooLarge();
  if (imageMime(data) !== mime) throw invalidImage();
  return { name: "attachment-" + (index + 1) + "." + attachmentExtensions[mime], mime, data };
}

function validateFeedback(input: unknown) {
  const { category, description, contact, originPageId, attachments, idempotencyKey,
    includeDiagnostics, diagnostics, publishPublicIssue } =
    (input ?? {}) as Partial<FeedbackSubmitRequest>;
  if (!category || !FEEDBACK_CATEGORIES.includes(category)) throw invalidArgument("Invalid feedback category.");
  const text = typeof description === "string" ? description.trim() : "";
  const length = [...text].length;
  if (length < 10 || length > 4000) throw invalidArgument("Feedback description must be 10 to 4000 characters.");
  if (contact !== undefined && (typeof contact !== "string" || [...contact].length > 128 || /[\p{Cc}\u2028\u2029]/u.test(contact)))
    throw invalidArgument("Contact must be a single line of at most 128 characters.");
  if (!Array.isArray(attachments) || attachments.length > maxAttachments)
    throw invalidArgument("Expected up to four image attachments.");
  if (idempotencyKey !== undefined && (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(idempotencyKey)))
    throw invalidArgument("Invalid feedback idempotency key.");
  return {
    category, description: text, contact: contact?.trim(), originPageId: feedbackOriginPageId(originPageId),
    attachments: attachments.map(decodeAttachment), idempotencyKey, includeDiagnostics: includeDiagnostics === true, diagnostics,
    publishPublicIssue: publishPublicIssue === true,
  };
}

function validateSecretaryFeedback(input: unknown): FeedbackRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalidArgument("反馈参数必须为对象。");
  const params = input as Partial<SecretaryFeedbackSubmitParams> & { contact?: unknown };
  if (params.contact !== undefined) throw invalidArgument("请通过主壳反馈页填写联系方式。");
  const { category, description, idempotencyKey, originPageId = "written-chat",
    includeDiagnostics = true, publishPublicIssue = false } = params;
  if (originPageId !== feedbackOriginPageId(originPageId)) throw invalidArgument("反馈来源页面无效。");
  if (typeof includeDiagnostics !== "boolean" || typeof publishPublicIssue !== "boolean")
    throw invalidArgument("诊断和公开 Issue 选项必须为布尔值。");
  const feedback = validateFeedback({
    category, description, idempotencyKey, originPageId, includeDiagnostics, publishPublicIssue, attachments: [],
  });
  return {
    ...feedback,
    description: [...redactFeedbackText(feedback.description)].slice(0, 4000).join(""),
  };
}

// Classic ZIP with no compression or data descriptors. Feedback bundles stay within ZIP32 limits.
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  for (let bit = 0; bit < 8; bit++) index = (index >>> 1) ^ ((index & 1) ? 0xedb88320 : 0);
  return index;
});

export function createStoreZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const filename = Buffer.from(name);
    let crc = 0xffffffff;
    for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 filename
    header.writeUInt16LE(0x21, 12); // 1980-01-01
    header.writeUInt32LE((crc ^ 0xffffffff) >>> 0, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, data);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    central.push(record, filename);
    offset += header.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function bundleZip(feedback: FeedbackRequest, diagnostics?: FeedbackDiagnostics): Buffer {
  const { category, description, contact, originPageId, attachments } = feedback;
  const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
  return createStoreZip([
    { name: "feedback.json", data: json({
      category, description, contact, origin_page_id: originPageId, attachments: attachments.map(({ name }) => name),
    }) },
    ...attachments,
    ...(feedback.includeDiagnostics && diagnostics ? [{ name: "diagnostics.json", data: json(diagnostics) }] : []),
  ]);
}

function makeMultipart(feedback: FeedbackRequest, app: FeedbackDiagnostics["app"],
  env: FeedbackDiagnostics["environment"], diagnostics?: FeedbackDiagnostics) {
  const arch = ["x64", "arm64", "universal"].includes(env.arch) ? env.arch : "other";
  const fields: Record<string, string | undefined> = {
    category: feedback.category,
    description: feedback.description,
    contact: feedback.contact || undefined,
    origin_page_id: feedback.originPageId,
    app_version: app.version,
    os: env.os,
    arch,
    locale: env.locale,
    publish_public_issue: feedback.publishPublicIssue ? "true" : undefined,
  };
  if (diagnostics) {
    const { app, environment: e, origin_page_id, plugins, collected_at } = diagnostics;
    fields.diagnostics = JSON.stringify({
      schema_version: 1, collected_at,
      app: { version: app.version, build: app.build, electron: e.electron_version, node: e.node_version },
      environment: { os: e.os, os_release: e.os_version, arch, locale: e.locale, window_frame: e.window_frame, theme: e.theme },
      origin_page_id, plugins,
      ...(diagnostics.recent_shell_events?.length ? { recent_shell_events: diagnostics.recent_shell_events } : {}),
    });
    if (Buffer.byteLength(fields.diagnostics) > 64 * 1024) throw invalidArgument("Feedback diagnostics exceed 64 KiB.");
  }
  const boundary = "hikoo-" + randomUUID();
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    parts.push(Buffer.from("--" + boundary + '\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + value + "\r\n"));
  }
  for (const { name, mime, data } of feedback.attachments) {
    parts.push(Buffer.from("--" + boundary + '\r\nContent-Disposition: form-data; name="attachments"; filename="' + name +
      '"\r\nContent-Type: ' + mime + "\r\n\r\n"), data, Buffer.from("\r\n"));
  }
  const body = Buffer.concat([...parts, Buffer.from("--" + boundary + "--\r\n")]);
  return {
    body,
    headers: {
      "Content-Type": "multipart/form-data; boundary=" + boundary,
      "Content-Length": String(body.length),
      "Idempotency-Key": feedback.idempotencyKey ?? randomUUID(),
      "User-Agent": "Hikoo/" + app.version + " (" + env.os + "; " + env.arch + ")",
    },
  };
}

interface FeedbackHttpResponse {
  status: number;
  retryAfter?: string;
  payload?: string;
}

function postFeedback(url: URL, { body, headers }: ReturnType<typeof makeMultipart>, signal: AbortSignal, socket?: Socket) {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const connection = socket ? {
    createConnection: () => socket, defaultPort: url.protocol === "https:" ? 443 : 80, headers: { ...headers, Host: url.host },
  } : { agent: false as const, headers };
  return new Promise<FeedbackHttpResponse>((resolve, reject) => {
    const req = request(url, { method: "POST", ...connection, signal, rejectUnauthorized: true }, res => {
      const result = { status: res.statusCode ?? 0, retryAfter: res.headers["retry-after"] };
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) {
          resolve(result);
          res.destroy();
        } else chunks.push(chunk);
      });
      res.once("error", reject);
      res.once("end", () => resolve({ ...result, payload: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end(body);
  });
}

function failure(code: FeedbackSubmitFailure["code"], message: string): FeedbackSubmitFailure {
  return { ok: false, code, message, suggestOfflineExport: code !== "VALIDATION_ERROR" && code !== "PAYLOAD_TOO_LARGE" };
}

export function validatePublicIssueUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*\/?$/.test(raw)) return;
  const url = new URL(raw);
  // Reject paths that the URL parser rewrites, including dot segments.
  if (url.href === raw) return url.href.replace(/\/$/, "");
}

function feedbackResult({ status, payload, retryAfter }: FeedbackHttpResponse): FeedbackSubmitResult {
  let record: Partial<FeedbackSubmitSuccess> & {
    message?: unknown;
    public_issue_status?: unknown;
    public_issue_url?: unknown;
    public_issue_number?: unknown;
  } = {};
  try { record = JSON.parse(payload ?? "") ?? {}; } catch {}
  const { id, ticket_no, status: state, attachments_count, created_at } = record;
  if ((status === 200 || status === 201) && typeof id === "string" && typeof ticket_no === "string" &&
      typeof state === "string" && typeof created_at === "string" &&
      typeof attachments_count === "number" && Number.isSafeInteger(attachments_count) && attachments_count >= 0) {
    const result: FeedbackSubmitSuccess = { ok: true, id, ticket_no, status: state, attachments_count, created_at };
    const issueStatus = record.public_issue_status ?? record.publicIssueStatus;
    if (issueStatus === "created" || issueStatus === "skipped" || issueStatus === "failed") result.publicIssueStatus = issueStatus;
    if (issueStatus === "created") {
      const url = validatePublicIssueUrl(record.public_issue_url ?? record.publicIssueUrl);
      const number = record.public_issue_number ?? record.publicIssueNumber;
      if (url) result.publicIssueUrl = url;
      if (typeof number === "number" && Number.isSafeInteger(number) && number > 0) result.publicIssueNumber = number;
    }
    return result;
  }
  const message = typeof record.message === "string" ? sanitizeFeedbackLogLine(record.message) : "";
  const retryAfterSeconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : undefined;
  if (status === 429) return {
    ...failure("RATE_LIMITED", message || "Too many feedback submissions. Try again later."), status,
    ...(Number.isSafeInteger(retryAfterSeconds) ? { retryAfterSeconds } : {}),
  };
  if (status === 413) return { ...failure("PAYLOAD_TOO_LARGE", message || "Feedback attachments are too large."), status };
  if ([400, 415, 422].includes(status))
    return { ...failure("VALIDATION_ERROR", message || "The feedback service rejected the submitted details."), status };
  return { ...failure("SERVER_ERROR", message || "The feedback service is unavailable."), status };
}

export class FeedbackService {
  private lastExportedPath?: string;
  private readonly previews: FeedbackDiagnostics[] = [];

  constructor(private readonly options: {
    appVersion: string;
    getPreferences(): UiPreferences;
    getShellLogPath?: () => string | undefined;
    flushShellLog?: () => void;
    throne?: Pick<SkyThrone, "getPluginInventory" | "call">;
    window: BrowserWindow;
    dialog: Pick<Dialog, "showSaveDialog" | "showOpenDialog">;
    shell: Pick<Shell, "showItemInFolder">;
  }) {}

  endpointStatus(): FeedbackEndpointStatus {
    const url = resolveFeedbackEndpoint();
    return url ? { configured: true, mode: "online", displayOrigin: url.origin } : { configured: false, mode: "offline-only" };
  }

  private async application(): Promise<FeedbackDiagnostics["app"]> {
    const product = await readFile(new URL("../desktop/package.json", import.meta.url), "utf8")
      .then(text => JSON.parse(text) as { productName?: string; version?: string; build?: string })
      .catch(() => undefined);
    return { name: product?.productName ?? "Hikoo", version: product?.version ?? this.options.appVersion,
      ...(product?.build ? { build: product.build } : {}) };
  }

  private environment(): FeedbackDiagnostics["environment"] {
    const prefs = this.options.getPreferences();
    const locale = prefs.locale.length <= 32 && /^[a-z]{2,8}(?:-[a-z\d]{1,8})*$/i.test(prefs.locale)
      ? prefs.locale : DEFAULT_UI_PREFERENCES.locale;
    return {
      os: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
      os_version: release(), arch: process.arch, electron_version: process.versions.electron ?? "",
      node_version: process.versions.node, locale, theme: prefs.theme, window_frame: prefs.windowFrame ?? "book",
    };
  }

  async collectFeedbackDiagnostics(origin: unknown, { cachePreview = true } = {}): Promise<FeedbackDiagnostics> {
    const { throne, getShellLogPath, flushShellLog } = this.options;
    const privateHome = hikooEnv.privateHome;
    flushShellLog?.();
    const [app, inventory, recentShellEvents] = await Promise.all([
      this.application(),
      throne?.getPluginInventory?.().catch(() => undefined),
      readRecentShellEvents(getShellLogPath?.() ?? (privateHome ? join(privateHome, "logs", "shell.log") : undefined)),
    ]);
    const diagnostics: FeedbackDiagnostics = {
      app, environment: this.environment(), origin_page_id: feedbackOriginPageId(origin),
      plugins: inventory?.plugins.flatMap(({ id, activeVersion, source, state, signatureStatus }) => source === "available" ? []
        : [{ id, version: activeVersion, source, state, signature_status: signatureStatus }]).slice(0, 100) ?? [],
      collected_at: new Date().toISOString(),
      ...(recentShellEvents.length ? { recent_shell_events: recentShellEvents } : {}),
    };
    if (cachePreview) {
      this.previews.unshift(diagnostics);
      if (this.previews.length > maxDiagnosticsPreviews) this.previews.pop();
    }
    return diagnostics;
  }

  private diagnosticsFor(feedback: FeedbackRequest): FeedbackDiagnostics | undefined {
    if (!feedback.includeDiagnostics) return;
    const { diagnostics, originPageId } = feedback;
    if (diagnostics?.origin_page_id === originPageId) {
      const preview = this.previews.find(entry =>
        entry.collected_at === diagnostics.collected_at && entry.origin_page_id === originPageId);
      if (preview) return preview;
    }
    throw invalidArgument("Refresh the feedback diagnostics preview and try again.");
  }

  submitFeedback(input: unknown): Promise<FeedbackSubmitResult> {
    return this.submit(input, false);
  }

  submitSecretaryFeedback(input: unknown): Promise<FeedbackSubmitResult> {
    return this.submit(input, true);
  }

  private async submit(input: unknown, secretary: boolean): Promise<FeedbackSubmitResult> {
    const url = resolveFeedbackEndpoint();
    if (!url) return failure("ENDPOINT_UNCONFIGURED", "Online feedback is unavailable. You can export this feedback locally.");
    const signal = AbortSignal.timeout(timeoutMs);
    let multipart: ReturnType<typeof makeMultipart>;
    try {
      const feedback = secretary ? validateSecretaryFeedback(input) : validateFeedback(input);
      const diagnostics = secretary
        ? (feedback.includeDiagnostics ? await this.collectFeedbackDiagnostics(feedback.originPageId, { cachePreview: false }) : undefined)
        : this.diagnosticsFor(feedback);
      multipart = makeMultipart(feedback, diagnostics?.app ?? await this.application(),
        diagnostics?.environment ?? this.environment(), diagnostics);
    } catch (error) {
      if (!isVortexError(error)) throw error;
      return failure(error.details?.code === "PAYLOAD_TOO_LARGE" ? "PAYLOAD_TOO_LARGE" : "VALIDATION_ERROR", error.message);
    }
    try {
      const send = async () => {
        let socket: Socket | undefined;
        try {
          if (!isLoopbackHttpHost(url.hostname) && url.hostname !== "[::1]") {
            const route = await this.options.throne?.call("vortex.core", "network.egress.endpoint", {}, hostCaller) as NetworkEgressEndpoint | undefined;
            signal.throwIfAborted();
            if (route?.mode === "proxy")
              ({ socket } = await openProxyConnection(url, { mode: "custom", url: route.url }, timeoutMs, signal));
          }
          signal.throwIfAborted();
          return await postFeedback(url, multipart, signal, socket);
        } finally {
          socket?.destroy();
        }
      };
      const deadline = new Promise<never>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      return feedbackResult(await Promise.race([deadline, send()]));
    } catch {
      return signal.aborted
        ? failure("TIMEOUT", "The feedback request timed out.")
        : failure("NETWORK_ERROR", "Could not reach the feedback service.");
    }
  }

  async exportFeedbackBundle(input: unknown): Promise<FeedbackExportResult> {
    const feedback = validateFeedback(input);
    const zip = bundleZip(feedback, this.diagnosticsFor(feedback));
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
    const { canceled, filePath } = await this.options.dialog.showSaveDialog(this.options.window, {
      defaultPath: "hikoo-feedback-" + timestamp + ".zip", filters: [{ name: "ZIP", extensions: ["zip"] }],
    });
    if (canceled || !filePath) return { canceled: true };
    await writeFile(filePath, zip, { mode: 0o600 });
    this.lastExportedPath = filePath;
    return { canceled: false, filePath };
  }

  revealLastExportedBundle(filePath: unknown): boolean {
    if (typeof filePath !== "string" || filePath !== this.lastExportedPath) return false;
    this.options.shell.showItemInFolder(filePath);
    return true;
  }

  async pickFeedbackImages(): Promise<FeedbackPickImagesResult> {
    const { filePaths, canceled } = await this.options.dialog.showOpenDialog(this.options.window, {
      properties: ["openFile", "multiSelections"], filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    const result: FeedbackPickImagesResult = { images: [], skipped: [] };
    if (canceled) return result;
    for (const path of filePaths) {
      const name = basename(path);
      try {
        if (result.images.length === maxAttachments) throw invalidArgument("At most four images can be added.");
        const file = await open(path, "r");
        try {
          const info = await file.stat();
          if (!info.isFile()) throw invalidImage();
          if (info.size > maxAttachmentBytes) throw imageTooLarge();
          const bytes = Buffer.alloc(info.size + 1);
          const { bytesRead } = await file.read(bytes);
          if (bytesRead !== info.size) throw invalidArgument("The selected image changed while it was read.");
          const data = bytes.subarray(0, bytesRead);
          const mimeType = imageMime(data);
          if (!mimeType) throw invalidImage();
          result.images.push({ name, mimeType, dataUrl: "data:" + mimeType + ";base64," + data.toString("base64") });
        } finally {
          await file.close();
        }
      } catch (error) {
        result.skipped.push(name + ": " + (isVortexError(error) ? error.message : "Could not read the image."));
      }
    }
    return result;
  }
}
