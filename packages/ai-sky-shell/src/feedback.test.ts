import * as assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserWindow } from "electron";
import { DEFAULT_UI_PREFERENCES, type FeedbackSubmitRequest } from "@hikoo-core/ai-law-contracts";
import {
  extractRecentShellEvents, FeedbackService, resolveFeedbackEndpoint, sanitizeFeedbackLogLine,
  sanitizeQuickFeedbackDraft, validatePublicIssueUrl,
} from "./feedback-service.js";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
const draft: FeedbackSubmitRequest = {
  category: "bug", description: "打开工作区后保存设置没有响应", contact: "tester@example.com", originPageId: "cli-workbench", includeDiagnostics: false,
  attachments: [{ name: "../image.png", mimeType: "image/png", dataUrl: "data:image/png;base64," + png }],
};
function env(t: TestContext, name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
}

test("quick feedback can hand off an incomplete draft without accepting BMP or oversized attachments", () => {
  const [picture] = draft.attachments;
  const tooLarge = Buffer.alloc(5 * 1024 * 1024 + 1);
  Buffer.from(png, "base64").copy(tooLarge);
  const forwarded = sanitizeQuickFeedbackDraft({
    category: "invalid",
    originPageId: "settings",
    lastOriginPageId: "cli-workbench",
    description: "  卡住了  ",
    publishPublicIssue: true,
    screenshotRemoved: true,
    captureWarn: "partially\ncaptured " + "w".repeat(400),
    attachments: [
      { ...picture, mimeType: { toString: null } },
      { ...picture, mimeType: "image/bmp", dataUrl: "data:image/bmp;base64,Qk0=" },
      { ...picture, dataUrl: "data:image/png;base64,Qk0=" },
      { ...picture, dataUrl: "data:image/png;base64," + tooLarge.toString("base64") },
      ...Array.from({ length: 5 }, (_, i) => ({ ...picture, name: `image-${i}.png` })),
    ],
  });
  assert.equal(forwarded.category, "bug");
  assert.equal(forwarded.originPageId, "settings");
  assert.equal(forwarded.lastOriginPageId, "cli-workbench");
  assert.equal(forwarded.description, "  卡住了  ");
  assert.equal(forwarded.publishPublicIssue, true);
  assert.equal(forwarded.screenshotRemoved, true);
  assert.equal(forwarded.captureWarn, ("partially captured " + "w".repeat(400)).slice(0, 300));
  assert.deepEqual(forwarded.attachments, Array.from({ length: 4 }, (_, i) => ({ ...picture, name: `image-${i}.png` })));

  const longDraft = sanitizeQuickFeedbackDraft({ description: "🙂".repeat(20_000) + "多", lastOriginPageId: "invalid" });
  assert.equal(longDraft.description, "🙂".repeat(20_000));
  assert.equal(longDraft.lastOriginPageId, "unknown");
  assert.deepEqual(sanitizeQuickFeedbackDraft(null).attachments, []);
});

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
  assert.match(String(received?.request.headers["user-agent"]), /^Hikoo\/\S+ \((macos|windows|linux); /);
  const fields = [...received!.body.matchAll(/Content-Disposition: form-data; name="([^"]+)"/g)].map(([, name]) => name);
  assert.deepEqual(fields.sort(), ["app_version", "arch", "attachments", "category", "contact", "description", "locale", "origin_page_id", "os"]);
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
  const sent = JSON.parse(received!.body.match(/name="diagnostics"\r\n\r\n([^\r\n]+)/)![1]);
  assert.equal(sent.environment.os_release, preview.environment.os_version);
  assert.deepEqual([preview.recent_shell_events, sent.recent_shell_events], [[event], [event]]);
  assert.doesNotMatch(received!.body, new RegExp('name="os_version"|"daemon_log_tail"|' + freeText));
  for (const includeDiagnostics of [true, false]) {
    assert.deepEqual(await service.exportFeedbackBundle({ ...selected, includeDiagnostics }), { canceled: false, filePath });
    const files = readStoreZip(await readFile(filePath));
    assert.equal(JSON.parse(files.get("feedback.json")!.toString()).description, draft.description);
    assert.deepEqual(files.get("attachment-1.png"), Buffer.from(png, "base64"));
    if (includeDiagnostics) assert.deepEqual(JSON.parse(files.get("diagnostics.json")!.toString()), preview);
    else assert.ok(!files.has("diagnostics.json"));
  }
  assert.equal(call.mock.callCount(), 0);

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
