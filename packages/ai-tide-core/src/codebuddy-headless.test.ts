import * as assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HarnessTurnEvent } from "@hikoo-core/ai-law-contracts";
import { configureModelsJsonGateway, openCodebuddyHeadlessSession } from "./codebuddy-headless.js";

test("CodeBuddy models.json uses configured token limits for gateway setup and headless launches", async t => {
  const profile = await mkdtemp(join(tmpdir(), "codebuddy-model-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const file = join(profile, "models.json");
  const readLimits = async (id: string) => {
    const { models } = JSON.parse(await readFile(file, "utf8"));
    const { maxInputTokens, maxOutputTokens } = models.find((row: { id: string }) => row.id === id);
    return [maxInputTokens, maxOutputTokens];
  };
  const { saved } = await configureModelsJsonGateway(profile, {
    baseUrl: "http://127.0.0.1:1/v1", modelId: "tui", apiKey: "fixture", contextLength: 512_000, maxOutputTokens: 16_384,
  });
  assert.equal(saved, true);
  assert.deepEqual(await readLimits("tui"), [512_000, 16_384]);

  for (const [model, override, expected] of [
    ["request-model", 1_000_000, [1_000_000, 24_000]],
    ["request-model", undefined, [256_000, 24_000]],
    ["unknown-model", undefined, [128_000, 8_192]],
  ] as const) {
    const session = await openCodebuddyHeadlessSession({
      targetId: "codebuddy", entryPath: process.execPath, profileDir: profile, configEnvKey: "CODEBUDDY_CONFIG_DIR",
      sessionOptions: { action: "new", entryPath: process.execPath, cwd: profile, model, contextWindowTokens: override },
      endpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", models: [
        { id: "alias", requestModel: "request-model", contextLength: 256_000, maxOutputTokens: 24_000 },
      ] },
    });
    try { assert.deepEqual(await readLimits(model), expected); }
    finally { await session.close(); }
  }
  assert.deepEqual(await readLimits("tui"), [512_000, 16_384]);
});

test("W16-M03 failed CodeBuddy spawn leaves an idle, retryable session with no phantom message", async t => {
  const dir = await mkdtemp(join(tmpdir(), "codebuddy-retry-")), entryPath = join(dir, "cli");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const session = await openCodebuddyHeadlessSession({
    targetId: "codebuddy", entryPath, profileDir: dir, configEnvKey: "CODEBUDDY_CONFIG_DIR",
    sessionOptions: { action: "new", entryPath, cwd: dir, model: "test" },
    endpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture" },
  });
  try {
    const events: string[] = [];
    session.onEvent(e => events.push(e.type));
    const result = await session.send("first");
    assert.deepEqual([result.accepted, result.complete, (await session.status()).state, (await session.history!()).messages],
      [false, false, "idle", []]);
    assert.deepEqual(events, ["turn-started", "turn-failed"]);
    await writeFile(entryPath, `#!${process.execPath}
let result = "";
process.stdin.setEncoding("utf8").on("data", chunk => result += chunk)
  .on("end", () => console.log(JSON.stringify({ type: "result", result })));
`, { mode: 0o755 });
    assert.equal((await session.send("one\ntwo")).text, "one\ntwo");
  } finally { await session.close(); }
});

test("CodeBuddy headless reports only the native session file under its gateway profile", async t => {
  const profile = await mkdtemp(join(tmpdir(), "codebuddy-size-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const project = join(profile, "projects", "workspace"), file = join(project, "thread.jsonl");
  const open = (nativeSessionId?: string) => openCodebuddyHeadlessSession({
    targetId: "codebuddy",
    entryPath: process.execPath,
    profileDir: profile,
    configEnvKey: "CODEBUDDY_CONFIG_DIR",
    sessionOptions: { action: nativeSessionId ? "resume" : "new", nativeSessionId, entryPath: process.execPath, cwd: profile },
    endpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", defaultModelId: "test-model" },
  });
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "unrelated.jsonl"), "another session");
  const unnamed = await open();
  try { assert.equal(await unnamed.fileSize!(), null); }
  finally { await unnamed.close(); }
  const session = await open("thread");
  try {
    assert.equal(await session.fileSize!(), null);
    await writeFile(file, "会话\n");
    assert.equal(await session.fileSize!(), Buffer.byteLength("会话\n"));
    await rm(file);
    assert.equal(await session.fileSize!(), null);
    await writeFile(file, "仍在磁盘\n");
  } finally { await session.close(); }
  assert.equal(await session.fileSize!(), null);
});

test("CodeBuddy headless preserves turnUsage and responseIds across ok, error, multi-step, and anonymous exits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "codebuddy-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = join(dir, "profile"), script = join(dir, "fake-cli.mjs"), launcher = join(dir, "fake-cli.sh");
  await writeFile(script, [
    "const mode = process.env.FAKE_CODEBUDDY_MODE;",
    "if (mode === 'is-error') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-err', message: { id: 'e1', model: 'glm-4.6', usage: { input_tokens: 100, output_tokens: 25 }, content: [] } }));",
    "  console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Tool failed', usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 25 } }));",
    "} else if (mode === 'multi-exit1') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-m', message: { id: 'm1', model: 'glm-4.6', usage: { input_tokens: 100, cache_read_input_tokens: 8, output_tokens: 2 }, content: [{ type: 'text', text: 'partial' }] } }));",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-m', message: { id: 'm2', model: 'glm-4.6', usage: { input_tokens: 10, output_tokens: 1 }, content: [] } }));",
    "  process.exit(1);",
    "} else if (mode === 'anon-multi') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-a', message: { model: 'glm-4.6', usage: { input_tokens: 50, output_tokens: 10 }, content: [] } }));",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-a', message: { model: 'glm-4.6', usage: { input_tokens: 20, output_tokens: 5 }, content: [] } }));",
    "  process.exit(1);",
    "} else if (mode === 'empty-result') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-e', message: { id: 'm1', model: 'glm-4.6', usage: { input_tokens: 100, cache_read_input_tokens: 8, output_tokens: 2 }, content: [] } }));",
    "  console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Failed', usage: {} }));",
    "} else if (mode === 'result-missing-cache') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-c', message: { id: 'a', model: 'glm-4.6', usage: { input_tokens: 100, cache_creation_input_tokens: 8, output_tokens: 2 }, content: [] } }));",
    "  console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Failed', usage: { input_tokens: 100, output_tokens: 2 } }));",
    "} else if (mode === 'same-id-refresh') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-r', message: { id: 'a', model: 'glm-4.6', usage: { input_tokens: 100, cache_creation_input_tokens: 8, output_tokens: 2 }, content: [] } }));",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-r', message: { id: 'a', model: 'glm-4.6', usage: { input_tokens: 100, output_tokens: 2 }, content: [] } }));",
    "  process.exit(1);",
    "} else if (mode === 'empty-assistant-usage') {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-u', message: { id: 'a', model: 'glm-4.6', usage: {}, content: [{ type: 'text', text: 'ok' }] } }));",
    "  console.log(JSON.stringify({ type: 'result', result: 'ok', usage: { input_tokens: 20, output_tokens: 5 } }));",
    "} else {",
    "  console.log(JSON.stringify({ type: 'assistant', session_id: 'cb-ok', message: { id: 'ok-1', model: 'glm-4.6', usage: { input_tokens: 20, output_tokens: 5 }, content: [{ type: 'text', text: 'done' }] } }));",
    "  console.log(JSON.stringify({ type: 'result', result: 'done', usage: { input_tokens: 20, output_tokens: 5 } }));",
    "}",
  ].join("\n"));
  await writeFile(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  await chmod(launcher, 0o755);

  const runMode = async (mode: string) => {
    const events: HarnessTurnEvent[] = [];
    const session = await openCodebuddyHeadlessSession({
      targetId: "codebuddy", entryPath: launcher, profileDir: profile, configEnvKey: "CODEBUDDY_CONFIG_DIR",
      extraEnv: { FAKE_CODEBUDDY_MODE: mode },
      sessionOptions: { action: "new", entryPath: launcher, cwd: dir, model: "glm-4.6" },
      endpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", defaultModelId: "glm-4.6" },
    });
    session.onEvent(e => events.push(e));
    try { return { result: await session.send("hi", { messageId: `msg-${mode}` }), events }; }
    finally { await session.close(); }
  };

  const errRes = await runMode("is-error");
  assert.deepEqual([errRes.result.accepted, errRes.result.complete, errRes.result.observedModel, errRes.result.servedModel], [true, false, undefined, "glm-4.6"]);
  assert.deepEqual(errRes.result.turnUsage, {
    source: "codebuddy:stream-json", inputTokens: 150, outputTokens: 25, cachedInputTokens: 40, cacheWriteInputTokens: 10, totalTokens: 175, responseIds: ["e1"],
  });
  const errEvt = errRes.events.find(e => e.type === "turn-failed");
  assert.equal(errEvt?.type === "turn-failed" && !("observedModel" in errEvt), true);
  assert.deepEqual(errEvt?.type === "turn-failed" ? errEvt.turnUsage : undefined, errRes.result.turnUsage);

  const okRes = await runMode("ok");
  assert.deepEqual([okRes.result.complete, okRes.result.observedModel, okRes.result.turnUsage?.totalTokens, okRes.result.turnUsage?.responseIds], [true, "glm-4.6", 25, ["ok-1"]]);

  const multiRes = await runMode("multi-exit1");
  assert.equal(multiRes.result.complete, false);
  assert.equal(multiRes.result.observedModel, undefined);
  assert.ok(!multiRes.events.some(e => e.type === "turn-completed"));
  assert.deepEqual([multiRes.result.turnUsage?.totalTokens, multiRes.result.turnUsage?.responseIds], [121, ["m1", "m2"]]);

  const anonRes = await runMode("anon-multi");
  assert.equal(anonRes.result.complete, false);
  assert.deepEqual([anonRes.result.turnUsage?.inputTokens, anonRes.result.turnUsage?.outputTokens, anonRes.result.turnUsage?.totalTokens], [70, 15, 85]);

  const emptyRes = await runMode("empty-result");
  assert.deepEqual([emptyRes.result.complete, emptyRes.result.turnUsage?.totalTokens, emptyRes.result.turnUsage?.responseIds], [false, 110, ["m1"]]);

  for (const mode of ["result-missing-cache", "same-id-refresh"] as const) {
    const res = await runMode(mode);
    assert.deepEqual([res.result.complete, res.result.turnUsage?.totalTokens, res.result.turnUsage?.cacheWriteInputTokens, res.result.turnUsage?.responseIds],
      [false, 110, 8, ["a"]], mode);
  }
  const emptyAsst = await runMode("empty-assistant-usage");
  assert.deepEqual([emptyAsst.result.complete, emptyAsst.result.turnUsage?.totalTokens, emptyAsst.result.turnUsage?.responseIds], [true, 25, ["a"]]);
});

test("CodeBuddy gateway history pages before the oldest message without repeats", async t => {
  const dir = await mkdtemp(join(tmpdir(), "codebuddy-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const windows = process.platform === "win32";
  const entryPath = join(dir, windows ? "codebuddy.cmd" : "codebuddy.sh");
  const result = '{"type":"result","session_id":"thread","result":"done"}';
  await writeFile(entryPath, windows ? `@echo ${result}\r\n` : `#!/bin/sh\necho '${result}'\n`, { mode: 0o700 });
  const session = await openCodebuddyHeadlessSession({
    targetId: "codebuddy", entryPath, profileDir: join(dir, "profile"), configEnvKey: "CODEBUDDY_CONFIG_DIR",
    sessionOptions: { action: "new", entryPath, cwd: dir },
    endpoint: { baseUrl: "http://127.0.0.1:1", apiKey: "fixture", defaultModelId: "model" },
  });
  try {
    const ids: string[] = [];
    for (let i = 1; i <= 21; i++) {
      const messageId = "m" + i;
      assert.equal((await session.send("hi", { messageId })).complete, true);
      ids.push("user-" + messageId, messageId);
    }
    const latest = await session.history!({ limit: 40 });
    const earlier = await session.history!({ limit: 40, beforeId: latest.oldestId });
    const unknown = await session.history!({ limit: 40, beforeId: "missing" });
    assert.deepEqual([latest, earlier, unknown].map(page => [page.messages.length, page.oldestId, page.truncated]),
      [[40, "user-m2", true], [2, "user-m1", false], [0, undefined, false]]);
    assert.deepEqual([...earlier.messages, ...latest.messages].map(m => m.id), ids);
  } finally { await session.close(); }
});
