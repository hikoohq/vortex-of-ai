import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConnectionOptions } from "node:tls";
import type { BrowserWindow } from "electron";
import { DEFAULT_UI_PREFERENCES, type FeedbackDiagnostics, type FeedbackSubmitRequest } from "@hikoo-core/ai-law-contracts";
import {
  extractRecentShellEvents, feedbackOriginPageId, FeedbackService, resolveFeedbackEndpoint, sanitizeFeedbackLogLine,
  validatePublicIssueUrl,
} from "./feedback-service.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const draft: FeedbackSubmitRequest = {
  category: "bug", description: "打开工作区后保存设置没有响应", contact: "tester@example.com", originPageId: "written-chat", includeDiagnostics: false,
  attachments: [{ name: "../image.png", mimeType: "image/png", dataUrl: "data:image/png;base64," + png }],
};
function env(t: TestContext, name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
}

test("feedback service errors redact paths, credentials and contact details", t => {
  env(t, "HIKOO_HOME", "/work/profile");
  env(t, "HIKOO_PRIVATE_HOME", "/work/profile/private");
  const secrets = ["Bearer opaque-bearer", "Basic dTpw", "sk-ant-xyz", "ghp_abcdef", "eyJ0.e30.signature",
    "https://user:password@local.example", "+1-415-555-0132", "(415) 555-0132", "private@local.example", "13812345678"];
  const safe = sanitizeFeedbackLogLine([homedir() + "/work", "/Users/someone/x", "C:\\Users\\nobody\\app",
    "/home/person/y", "/work/profile/private/z", "/work/profile/y", ...secrets].join(" "));
  assert.match(safe, /~\/work ~\/x ~\\app ~\/y <hikoo-private>\/z <hikoo-home>\/y/);
  for (const secret of secrets) assert.ok(!safe.includes(secret));
  assert.match(safe, /\[REDACTED_EMAIL\] \[REDACTED_PHONE\]$/);
  const crash = "[shell] host window renderer gone: crashed (exit 1)";
  const recent = extractRecentShellEvents([crash + " /Users/someone/file " + secrets.join(" "),
    "[shell] embedded view plugin-x console: window unresponsive", "[shell] failed to load: private", "chat " + crash].join("\n"));
  assert.equal(recent.length, 1);
  assert.match(recent[0], /~\/file.*REDACTED_EMAIL.*REDACTED_PHONE/);
  assert.equal(extractRecentShellEvents((crash + "\n").repeat(45)).length, 40);
  const large = extractRecentShellEvents((crash + " " + "界".repeat(250) + "\n").repeat(45) + "[shell] daemon-reconnect");
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 8192 && large.at(-1) === "[shell] daemon-reconnect");
});

test("feedbackOriginPageId maps legacy cli-workbench to written-chat", () => {
  assert.equal(feedbackOriginPageId("cli-workbench"), "written-chat");
  assert.equal(feedbackOriginPageId("written-chat"), "written-chat");
  assert.equal(feedbackOriginPageId("catalog"), "catalog");
  assert.equal(feedbackOriginPageId("nonexistent-page"), "unknown");
});

test("public issue links require a canonical GitHub HTTPS issue path", () => {
  const valid = "https://github.com/hikoohq/hikoo/issues/42";
  assert.equal(validatePublicIssueUrl(valid), valid);
  assert.equal(validatePublicIssueUrl(valid + "/"), valid);
  for (const candidate of [undefined, 42, "javascript:void(0)", valid.replace("https:", "http:"),
    valid.replace("github.com", "github.com.example.com"), valid.replace("github.com", "github.com:443"),
    valid.replace("github.com", "name:password@github.com"), valid.replace("hikoohq", ".."),
    valid.replace("issues/42", "pull/42"), valid.replace("42", "0"), valid + "?redirect=1", valid + "#heading", valid + "\n"]) {
    assert.equal(validatePublicIssueUrl(candidate), undefined, String(candidate));
  }
});

function readStoreZip(zip: Buffer) {
  const files = new Map<string, Buffer>();
  for (let offset = 0; zip.readUInt32LE(offset) === 0x04034b50;) {
    const filename = offset + 30, start = filename + zip.readUInt16LE(offset + 26);
    const end = start + zip.readUInt32LE(offset + 18);
    files.set(zip.toString("utf8", filename, start), zip.subarray(start, end));
    offset = end;
  }
  return files;
}

test("feedback retains the eight most recent diagnostics previews across overlapping requests", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const root = await mkdtemp(join(tmpdir(), "hikoo-feedback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, "feedback.zip");
  const service = new FeedbackService({ appVersion: "0.0.0", getPreferences: () => DEFAULT_UI_PREFERENCES,
    window: {} as BrowserWindow, getShellLogPath: () => join(root, "shell.log"),
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: false, filePath }) },
    shell: { showItemInFolder() {} } });
  const request = (diagnostics: FeedbackDiagnostics): FeedbackSubmitRequest =>
    ({ ...draft, originPageId: diagnostics.origin_page_id, includeDiagnostics: true, diagnostics });

  const oldest = await service.collectFeedbackDiagnostics("market");
  t.mock.timers.tick(1);
  const pageAndOverlay = await Promise.all([
    service.collectFeedbackDiagnostics("settings"),
    service.collectFeedbackDiagnostics("market"),
  ]);
  for (let index = 0; index < 6; index++) {
    t.mock.timers.tick(1);
    await service.collectFeedbackDiagnostics("market");
  }

  await assert.rejects(service.exportFeedbackBundle(request(oldest)), { code: "INVALID_ARGUMENT" });
  for (const preview of pageAndOverlay) {
    assert.deepEqual(await service.exportFeedbackBundle(request(preview)), { canceled: false, filePath });
    const files = readStoreZip(await readFile(filePath));
    assert.deepEqual(JSON.parse(files.get("diagnostics.json")!.toString()), preview);
  }
});

test("feedback POST sends the endpoint Host through the CONNECT tunnel", { timeout: 10_000 }, async t => {
  const endpoint = "feedback.example.invalid";
  const tls = createRequire(import.meta.url)("node:tls") as typeof import("node:tls");
  const tlsConnect = t.mock.method(tls, "connect", ({ socket, servername, rejectUnauthorized }: ConnectionOptions) => {
    assert.ok(socket);
    assert.equal(servername, endpoint);
    assert.equal(rejectUnauthorized, true);
    // Keep the HTTP serialization and CONNECT exchange real while substituting the TLS layer.
    queueMicrotask(() => socket.emit("secureConnect"));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => { tlsConnect.mock.restore(); syncBuiltinESMExports(); });

  const hosts: string[] = [], authorities: Array<string | undefined> = [];
  const receipt = { id: "feedback-id", ticket_no: "FB-20261204-8F3A", status: "open", attachments_count: 1, created_at: "2026-12-04T05:31:02Z" };
  const proxy = createServer((request, response) => {
    if (request.method === "POST") hosts.push(...request.rawHeaders.filter((_value, i, headers) =>
      i % 2 === 1 && headers[i - 1].toLowerCase() === "host"));
    request.resume();
    request.once("end", () => response.writeHead(201).end(JSON.stringify(receipt)));
  });
  proxy.on("connect", (request, socket) => {
    authorities.push(request.url);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    proxy.emit("connection", socket);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));

  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const service = new FeedbackService({ appVersion: "0.0.0", getPreferences: () => DEFAULT_UI_PREFERENCES,
    throne: { call: async () => ({ mode: "proxy", url }) }, window: {} as BrowserWindow,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: "" }) },
    shell: { showItemInFolder() {} } });
  env(t, "HIKOO_FEEDBACK_ENDPOINT", `https://${endpoint}/`);
  for (const host of [endpoint, `${endpoint}:8443`]) {
    process.env.HIKOO_FEEDBACK_ENDPOINT = `https://${host}/`;
    assert.deepEqual(await service.submitFeedback(draft), { ok: true, ...receipt });
  }
  assert.deepEqual(authorities, [`${endpoint}:443`, `${endpoint}:8443`]);
  assert.deepEqual(hosts, [endpoint, `${endpoint}:8443`]);
});

test("feedback shares the confirmed preview between loopback POST and ZIP export", async t => {
  let received: { request: IncomingMessage; body: string } | undefined;
  const receipt = { id: "feedback-id", ticket_no: "FB-20261204-8F3A", status: "open", attachments_count: 1, created_at: "2026-12-04T05:31:02Z" };
  let reply: object = receipt;
  let status = 201;
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const chunk of request) parts.push(chunk);
    received = { request, body: Buffer.concat(parts).toString("latin1") };
    response.writeHead(status).end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const addr = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  env(t, "HIKOO_FEEDBACK_ENDPOINT", " " + addr + "/ ");
  env(t, "HIKOO_FEEDBACK_API_URL", "http://localhost:1");
  const filePath = join(await mkdtemp(join(tmpdir(), "hikoo-feedback-")), "feedback.zip");
  t.after(() => rm(dirname(filePath), { recursive: true, force: true }));
  const freeText = "private conversation from a log";
  const shellLog = join(dirname(filePath), "shell.log"), event = "[shell] daemon-reconnect: throne reconnected";
  await writeFile(shellLog, freeText.repeat(10_000) + "\n" + event + "\n");
  const call = t.mock.fn(async () => ({ lines: [freeText] }));
  const service = new FeedbackService({ appVersion: "0.0.0", getPreferences: () => DEFAULT_UI_PREFERENCES,
    throne: { call }, window: {} as BrowserWindow, getShellLogPath: () => shellLog,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: false, filePath }) },
    shell: { showItemInFolder() {} } });
  assert.equal(resolveFeedbackEndpoint({})?.href, "https://hikoohq.com/api/feedback");
  assert.equal(resolveFeedbackEndpoint({ HIKOO_FEEDBACK_ENDPOINT: "offline" }), undefined);
  assert.equal(resolveFeedbackEndpoint({ HIKOO_FEEDBACK_ENDPOINT: " ", HIKOO_FEEDBACK_API_URL: addr })?.href, addr + "/api/feedback");
  assert.deepEqual(await service.submitFeedback(draft), { ok: true, ...receipt });
  assert.deepEqual([received?.request.method, received?.request.url], ["POST", "/api/feedback"]);
  assert.match(received?.request.headers["content-type"] ?? "", /^multipart\/form-data; boundary=/);
  assert.match(String(received?.request.headers["idempotency-key"]), /^[0-9a-f-]{36}$/);
  assert.equal(received?.request.headers["user-agent"], "Hikoo");
  const fields = [...received!.body.matchAll(/Content-Disposition: form-data; name="([^"]+)"/g)].map(([, name]) => name);
  assert.deepEqual(fields.sort(), ["attachments", "category", "contact", "description", "origin_page_id"]);
  assert.match(received?.body ?? "", /name="attachments"; filename="attachment-1.png"\r\nContent-Type: image\/png/);
  assert.ok(received?.body.includes(Buffer.from(png, "base64").toString("latin1")));
  const refresh = "Refresh the feedback diagnostics preview and try again.";
  const rejectsPreview = async (request: FeedbackSubmitRequest) => {
    assert.deepEqual(await service.submitFeedback(request), { ok: false, code: "VALIDATION_ERROR", message: refresh, suggestOfflineExport: false });
    await assert.rejects(service.exportFeedbackBundle(request), { code: "INVALID_ARGUMENT", message: refresh });
  };
  const checked = { ...draft, includeDiagnostics: true };
  await rejectsPreview(checked);
  const preview = await service.collectFeedbackDiagnostics(draft.originPageId);
  assert.ok(!Object.hasOwn(preview, "daemon_log_tail") && !JSON.stringify(preview).includes(freeText));
  const selected = { ...checked, diagnostics: { ...preview, daemon_log_tail: [freeText] } };
  await rejectsPreview({ ...selected, originPageId: "settings" });
  await rejectsPreview({ ...checked, diagnostics: { ...preview, origin_page_id: "settings" } });
  await rejectsPreview({ ...checked, diagnostics: { ...preview, collected_at: new Date(0).toISOString() } });
  assert.deepEqual(await service.submitFeedback(selected), { ok: true, ...receipt });
  const { app, environment } = preview;
  assert.equal(received!.request.headers["user-agent"], "Hikoo/" + app.version + " (" + environment.os + "; " + environment.arch + ")");
  const arch = ["x64", "arm64", "universal"].includes(environment.arch) ? environment.arch : "other";
  for (const [field, value] of Object.entries({ app_version: app.version, os: environment.os, arch, locale: environment.locale })) {
    assert.ok(received!.body.includes('name="' + field + '"\r\n\r\n' + value + '\r\n'), field);
  }
  const sent = JSON.parse(received!.body.match(/name="diagnostics"\r\n\r\n([^\r\n]+)/)![1]);
  assert.equal(sent.environment.os_release, preview.environment.os_version);
  assert.deepEqual([preview.recent_shell_events, sent.recent_shell_events], [[event], [event]]);
  assert.doesNotMatch(received!.body, new RegExp('name="os_version"|"daemon_log_tail"|' + freeText));
  assert.deepEqual(await service.submitFeedback({ ...selected, includeDiagnostics: false }), { ok: true, ...receipt });
  assert.equal(received!.request.headers["user-agent"], "Hikoo");
  assert.doesNotMatch(received!.body, /name="(diagnostics|app_version|arch|locale|os)"/);
  for (const includeDiagnostics of [true, false]) {
    assert.deepEqual(await service.exportFeedbackBundle({ ...selected, includeDiagnostics }), { canceled: false, filePath });
    const files = readStoreZip(await readFile(filePath));
    assert.equal(JSON.parse(files.get("feedback.json")!.toString()).description, draft.description);
    assert.deepEqual(files.get("attachment-1.png"), Buffer.from(png, "base64"));
    if (includeDiagnostics) assert.deepEqual(JSON.parse(files.get("diagnostics.json")!.toString()), preview);
    else assert.ok(!files.has("diagnostics.json"));
  }
  assert.equal(call.mock.callCount(), 0);

  const newEvent = "[shell] window unresponsive /Users/fixture/project";
  await writeFile(shellLog, newEvent + "\n");
  const body = "Detailed reproduction steps\n" + "x".repeat(500) + "\nUses sk-fixture-key at /Users/fixture/project.";
  const secretary = { category: "bug", description: body };
  assert.deepEqual(await service.submitSecretaryFeedback(secretary), { ok: true, ...receipt });
  assert.match(received!.body, /Detailed reproduction steps\nx{500}\n/);
  assert.match(received!.body, /Uses \[REDACTED\] at ~\/project/);
  assert.match(received!.body, /name="origin_page_id"\r\n\r\nwritten-chat/);
  assert.doesNotMatch(received!.body, /sk-fixture-key|name="contact"|publish_public_issue|filename=/);
  const secretaryDiagnostics = JSON.parse(received!.body.match(/name="diagnostics"\r\n\r\n([^\r\n]+)/)![1]);
  assert.deepEqual(secretaryDiagnostics.recent_shell_events, ["[shell] window unresponsive ~/project"]);
  await service.submitSecretaryFeedback({ ...secretary, includeDiagnostics: false, publishPublicIssue: true, originPageId: "settings" });
  assert.equal(received!.request.headers["user-agent"], "Hikoo");
  assert.doesNotMatch(received!.body, /name="(app_version|arch|locale|os)"/);
  assert.match(received!.body, /name="publish_public_issue"\r\n\r\ntrue/);
  assert.doesNotMatch(received!.body, /name="diagnostics"/);
  const lastRequest = received;
  for (const patch of [
    { contact: "private@local.example" }, { contact: "" }, { contact: null }, { idempotencyKey: "too-short" },
    { description: "x".repeat(4001) }, { publishPublicIssue: "true" }, { originPageId: "other-page" },
  ]) {
    const rejected = await service.submitSecretaryFeedback({ ...secretary, ...patch });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "VALIDATION_ERROR");
  }
  assert.equal(received, lastRequest);

  const submitWithKey = async (idempotencyKey?: string) => {
    assert.deepEqual(await service.submitSecretaryFeedback({ ...secretary, idempotencyKey, includeDiagnostics: false }), { ok: true, ...receipt });
    assert.doesNotMatch(received!.body, /name="contact"/);
    return received!.request.headers["idempotency-key"];
  };
  const stableKey = "secretary-approved-request-001";
  assert.equal(await submitWithKey(stableKey), stableKey);
  assert.equal(await submitWithKey(stableKey), stableKey);
  const independent = [await submitWithKey(), await submitWithKey()];
  for (const key of independent) assert.match(String(key), /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(independent[0], independent[1]);
  assert.deepEqual(await service.exportFeedbackBundle(selected), { canceled: false, filePath });
  assert.deepEqual(JSON.parse(readStoreZip(await readFile(filePath)).get("diagnostics.json")!.toString()), preview);

  const issueUrl = "https://github.com/hikoohq/hikoo/issues/42";
  const created = { ok: true, ...receipt, publicIssueStatus: "created", publicIssueUrl: issueUrl, publicIssueNumber: 42 };
  reply = { ...receipt, public_issue_status: "created", public_issue_url: issueUrl, public_issue_number: 42 };
  assert.deepEqual(await service.submitFeedback({ ...draft, publishPublicIssue: true }), created);
  assert.match(received!.body, /name="publish_public_issue"\r\n\r\ntrue\r\n/);

  status = 200;
  reply = { ...receipt, publicIssueStatus: "created", publicIssueUrl: issueUrl, publicIssueNumber: 42 };
  assert.deepEqual(await service.submitFeedback({ ...draft, publishPublicIssue: true }), created);
  for (const publicIssueStatus of ["skipped", "failed"]) {
    reply = { ...receipt, public_issue_status: publicIssueStatus, public_issue_url: issueUrl, public_issue_number: 42 };
    assert.deepEqual(await service.submitFeedback({ ...draft, publishPublicIssue: true }), { ok: true, ...receipt, publicIssueStatus });
  }
  for (const number of ["42", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    reply = { ...receipt, public_issue_status: "created", public_issue_url: "https://github.com.example.com/hikoohq/hikoo/issues/42",
      public_issue_number: number };
    assert.deepEqual(await service.submitFeedback(draft), { ok: true, ...receipt, publicIssueStatus: "created" });
  }
  reply = { ...receipt, public_issue_status: "pending" };
  for (const publishPublicIssue of [false, "true", 1]) {
    assert.deepEqual(await service.submitFeedback({ ...draft, publishPublicIssue }), { ok: true, ...receipt });
    assert.doesNotMatch(received!.body, /name="publish_public_issue"/);
  }
  status = 503;
  reply = { message: "Temporarily unavailable" };
  assert.deepEqual(await service.submitFeedback({ ...draft, idempotencyKey: "fixed-key-123456" }),
    { ok: false, code: "SERVER_ERROR", message: "Temporarily unavailable", status: 503, suggestOfflineExport: true });
  assert.equal(received?.request.headers["idempotency-key"], "fixed-key-123456");
});
