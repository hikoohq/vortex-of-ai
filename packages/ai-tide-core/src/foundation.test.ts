import * as assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HistorianDistillProgress, PluginHostBridge } from "@hikoo-core/ai-law-contracts";
import { formatContextEntries, formatHarnessMessagesForHandoff } from "./context-format.js";
import { distillWithHistorian, HistorianJobRunner } from "./historian.js";
import { parseProxyImport } from "./proxy-import.js";
import { directoryFinder, isPathWithin, writeJsonAtomic } from "./storage.js";

test("Windows JSON replacement retries sharing errors and leaves no temporary file", async t => {
  const root = await mkdtemp(join(tmpdir(), "hikoo-atomic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "state.json");
  await writeFile(target, '{"revision":1}\n');
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const rename = fs.rename, original = Object.getOwnPropertyDescriptor(process, "platform")!;
  let tries = 0;
  const mock = t.mock.method(fs, "rename", async (source: string, destination: string) => {
    if (destination === target) {
      const code = ["EPERM", "EBUSY"][tries++];
      if (code) throw Object.assign(new Error(code), { code });
    }
    await rename(source, destination);
  });
  syncBuiltinESMExports();
  try {
    Object.defineProperty(process, "platform", { ...original, value: "win32" });
    await writeJsonAtomic(target, { revision: 2 });
    assert.equal(tries, 3);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { revision: 2 });
    tries = 0;
    Object.defineProperty(process, "platform", { ...original, value: "linux" });
    await assert.rejects(writeJsonAtomic(target, { revision: 3 }), { code: "EPERM" });
    assert.equal(tries, 1);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { revision: 2 });
    assert.deepEqual(await readdir(root), ["state.json"]);
  } finally {
    Object.defineProperty(process, "platform", original);
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("path containment follows macOS and Windows case and Unicode conventions without matching sibling paths", () => {
  assert.equal(isPathWithin("/Projects/Café", "/projects/CAFE\u0301/repo", "darwin"), true);
  assert.equal(isPathWithin("/Projects/Café", "/Projects/Cafe\u0301/repo", "linux"), false);
  assert.equal(isPathWithin("/Projects/Café", "/projects/café-other/repo", "darwin"), false);
  assert.equal(isPathWithin("C:\\Projects\\Café", "c:/projects/CAFE\u0301/repo", "win32"), true);
  assert.equal(isPathWithin("C:\\Projects\\Café", "D:\\Projects\\Café\\repo", "win32"), false);
});

test("a prepared directory lookup returns the first directory that contains the path", () => {
  const directories = ["/Projects/App/nested", "/Projects/Café", "/Projects/App", "/Projects/App/late"];
  const find = directoryFinder(directories, directory => directory, "darwin");
  assert.equal(find("/projects/app/NESTED/file"), "/Projects/App/nested");
  assert.equal(find("/Projects/App/late/file"), "/Projects/App");
  assert.equal(find("/projects/CAFE\u0301"), "/Projects/Café");
  assert.equal(find("/Projects/App-other/file"), undefined);
  assert.equal(directoryFinder(directories, directory => directory, "linux")("/projects/app/file"), undefined);
  assert.equal(directoryFinder(["C:\\Projects\\App"], directory => directory, "win32")("c:/projects/app/file"), "C:\\Projects\\App");
});

test("proxy import separates credentials and identifies unsupported Clash entries", () => {
  const { nodes, skippedUnsupported } = parseProxyImport([
    "proxies:", '  - { name: Office, type: http, server: proxy.example, port: 8080, username: demo, password: "a#b" }',
    "  - { name: Other, type: vless, server: proxy.example, port: 8443 }",
    "listeners:", "  - { name: Local, type: mixed, listen: 0.0.0.0, port: 7890 }",
  ].join("\n"));
  assert.deepEqual(nodes[0].auth, { username: "demo", password: "a#b" });
  assert.ok(!JSON.stringify(nodes[0].node).includes("a#b"));
  assert.deepEqual([nodes[1].node.host, nodes[1].node.protocol, skippedUnsupported[0].type], ["127.0.0.1", "http", "vless"]);
  assert.equal(parseProxyImport("socks5h://demo:a%23b@proxy.example:1080").nodes[0].auth?.password, "a#b");
});

test("Historian opens tool-free sessions for each batch and closes even a failed extraction", async () => {
  const calls: string[] = [], progress: HistorianDistillProgress[] = [];
  let fail = false;
  const host: Pick<PluginHostBridge, "callCapability"> = {
    async callCapability<T>(_cap: string, method: string, params?: Record<string, unknown>) {
      calls.push(method);
      if (method === "sessions.open") {
        assert.deepEqual(params, { identity: "historian", cwd: "/knowledge", omitTools: true });
        return { id: "session" } as T;
      }
      if (method === "harness.send" && fail) throw Error("Send failed");
      return { accepted: true, complete: true, text: "# Review\n\n[notes] evidence" } as T;
    },
  };
  const request = { identityId: "historian", instruction: "Review", targetTier: "global",
    defaultCwd: "/knowledge", maxChunkChars: 48, sources: [{ id: "notes", kind: "doc", title: "Notes", content: "x".repeat(60) }] } as const;
  for (const selection of [{ identityId: undefined }, { harnessId: "default" }])
    await assert.rejects(distillWithHistorian(host, { ...request, ...selection, sources: [...request.sources] }), { code: "INVALID_ARGUMENT" });
  const draft = await distillWithHistorian(host, { ...request, sources: [...request.sources] }, (event) => progress.push(event));
  assert.deepEqual(progress.map((p) => p.phase), ["extracting", "extracting", "synthesizing"]);
  assert.equal(draft.suggestedFileName, "Review.md");
  assert.equal(calls.filter((call) => call === "harness.closeSession").length, 3);
  fail = true;
  await assert.rejects(distillWithHistorian(host, { ...request, sources: [...request.sources] }), /Send failed/);
  assert.equal(calls.at(-1), "harness.closeSession");
});

test("context reserves the summary first and keeps the newest eligible entries", () => {
  const body = "[前文摘要]\nplan\n\n### Review\n[子代理结论] done\n[工具] read\n[改动文件] a.ts";
  const result = formatContextEntries([{ role: "user", text: "earlier" },
    { role: "subagent", speaker: " Review ", subagentSummary: "done", tools: [{ name: "read" }], changedFiles: ["a.ts"] }],
    { headSummary: "plan", includeTools: true, maxChars: body.length });
  assert.deepEqual(result, { body, truncated: true, includedCount: 1, omittedCount: 1, charCount: body.length });
  assert.equal(formatHarnessMessagesForHandoff([{ id: "m", role: "assistant", parts: [{ type: "text", text: "abcd" }] }], { maxPartChars: 3 }).body, "### 助手\nabc…");
});

test("HistorianJobRunner lists newest-first summaries and never evicts running jobs at cap 50", async () => {
  const pending: Array<() => void> = [];
  const host: Pick<PluginHostBridge, "callCapability"> = {
    async callCapability<T>(_cap: string, method: string) {
      if (method === "sessions.open") return { id: "s" } as T;
      if (method === "harness.send") {
        await new Promise<void>((r) => pending.push(r));
        return { accepted: true, complete: true, text: "# Draft Title\n\nBody" } as T;
      }
      return {} as T;
    },
  };
  const runner = new HistorianJobRunner(host);
  const req = { identityId: "h", instruction: "Distill", targetTier: "workspace", workspaceId: "ws-1", topic: "T",
    defaultCwd: "/k", sources: [{ id: "1", kind: "doc", title: "D", content: "hi" }] } as const;
  const echoesDraft = await distillWithHistorian(
    { callCapability: async <T,>(_c: string, m: string) => (m === "sessions.open" ? { id: "s" } : { accepted: true, complete: true, text: "# E\n\nBody" }) as T },
    { ...req, sources: [{ id: "s1", kind: "session", title: "S", content: "hi" }] },
  );
  assert.equal(echoesDraft.frontmatter.source, "echoes");
  const echoesJob = runner.start({ ...req, sources: [{ id: "s1", kind: "session", title: "S", content: "hi" }] });
  assert.equal(runner.get(echoesJob.jobId)?.sourceKind, "echoes");
  runner.cancel(echoesJob.jobId);
  const active = runner.start({ ...req, sources: [...req.sources] });
  for (let i = 0; i < 55; i++) {
    const j = runner.start({ ...req, topic: `job-${i}`, sources: [...req.sources] });
    runner.cancel(j.jobId);
  }
  const summaries = runner.list();
  assert.equal(summaries.length, 50);
  assert.ok(summaries.some((s) => s.jobId === active.jobId && s.state === "running" && s.sourceKind === "workspace"));
  assert.equal(summaries[0].topic, "job-54");
  assert.equal("draft" in summaries[0], false);
  runner.dispose();
});
