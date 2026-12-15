import * as assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
