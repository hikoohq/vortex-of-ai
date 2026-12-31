import * as assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { lstat, mkdir, rename, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { get, request, ServerResponse, type RequestOptions } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { DETAIL_CODES, type LocalMediaStreamResponse, type RpcCallContext } from "@hikoo-core/ai-law-contracts";
import { createWorkspace, readWorkspaceFile, removeResource, writeWorkspaceFile } from "@hikoo-core/ai-scroll-spec";
import { LocalMediaServer } from "../local-media-server.js";
import { resolveLocalFilePath, WorkspaceLocations } from "../workspace-locations.js";
import { setTestEnv } from "./daemon-fixture.js";
import { host, setupSessions, written } from "./session-fixture.js";

const name = "媒体 试播 # %.MP4";
const mp4 = Buffer.from("000000186674797069736f6d", "hex");
const workspaceInput = { workspaceId: "project", relativePath: name };
const remote = { ...host, terminalPeer: { connectionId: "remote:fixture" } };
const openUnavailable = { code: "NOT_SUPPORTED", details: { code: DETAIL_CODES.OPEN_PATH_UNAVAILABLE } };
const revealUnavailable = { code: "NOT_SUPPORTED", details: { code: DETAIL_CODES.REVEAL_UNAVAILABLE } };
const unsafe = { code: "FORBIDDEN", details: { code: DETAIL_CODES.UNSAFE_OPEN_BLOCKED } };
const forbidden = { code: "FORBIDDEN" };
const library: RpcCallContext = { callerKind: "plugin", callerId: "hikoo.library-of-ai" };

test("a workspace revocation also cancels a grant waiting on file validation", async t => {
  const server = new LocalMediaServer();
  t.after(() => server.dispose());
  let finish!: () => void;
  const validate = new Promise<void>(resolve => { finish = resolve; });
  const pending = server.issueWorkspace("project", async () => {
    await validate;
    return { canonicalPath: "", dev: 0n, ino: 0n, size: 0, mimeType: "audio/flac" };
  });
  server.revokeWorkspace("project");
  finish();
  await assert.rejects(pending, openUnavailable);
});

test("disposing the media server cancels a grant waiting for the listener", async () => {
  const server = new LocalMediaServer();
  const pending = server.issue({ canonicalPath: "", dev: 0n, ino: 0n, size: 0,
    mimeType: "audio/flac" });
  const disposal = server.dispose();
  await assert.rejects(pending, openUnavailable);
  await disposal;
});

function requestMedia(url: string | URL, options?: RequestOptions): Promise<Response> {
  return new Promise((resolve, reject) => {
    const call = request(url, { agent: false, ...options }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.once("error", reject);
      response.once("end", () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === "string") headers.set(name, value);
        }
        resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode, headers }));
      });
    });
    call.once("error", reject);
    call.end();
  });
}

async function fixture(t: TestContext) {
  const f = await setupSessions(t);
  const os = createRequire(import.meta.url)("node:os") as typeof import("node:os");
  const mockedHome = t.mock.method(os, "homedir", () => f.root);
  syncBuiltinESMExports();
  t.after(() => { mockedHome.mock.restore(); syncBuiltinESMExports(); });
  return f;
}

test("loopback media serves exact GET and HEAD ranges and rejects cross-site and unknown tokens", async t => {
  const f = await fixture(t);
  const path = join(f.workspace, name);
  const bytes = Buffer.alloc(4096, 0x40);
  mp4.copy(bytes);
  await writeFile(path, bytes);
  const raw = join(tmpdir(), basename(f.root), "workspace", name);
  assert.equal(realpathSync(raw), path);
  if (process.platform === "darwin") {
    assert.equal(realpathSync("/var"), "/private/var");
    t.diagnostic(`Darwin /var resolves to ${realpathSync("/var")}. tmpdir() resolves to ${realpathSync(tmpdir())}.`);
  }
  const workspaceStream = f.core<LocalMediaStreamResponse>("media.issueWorkspaceStream", workspaceInput, library);
  const localStream = f.core<LocalMediaStreamResponse>("media.issueLocalFileStream", { path: raw }, written);
  const [{ streamUrl }, local] = await Promise.all([workspaceStream, localStream]);
  assert.match(streamUrl, /^http:\/\/127\.0\.0\.1:\d+\/media\/[\w-]{43}$/);
  assert.equal(new URL(local.streamUrl).port, new URL(streamUrl).port);
  assert.notEqual(local.streamUrl, streamUrl);

  const response = await requestMedia(streamUrl, { headers: { Range: "bytes=0-1023", Origin: "vortex://app" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 0-1023/4096");
  assert.equal(response.headers.get("content-length"), "1024");
  assert.equal(response.headers.get("accept-ranges"), "bytes");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("content-type"), "video/mp4");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(0, 1024));
  const full = await requestMedia(local.streamUrl);
  assert.equal(full.status, 200);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);

  for (const [range, expected, length] of [
    ["bytes=4093-", "bytes 4093-4095/4096", "3"],
    ["bytes=-4", "bytes 4092-4095/4096", "4"],
    ["bytes=4094-999999", "bytes 4094-4095/4096", "2"],
    ["bytes=-999999", "bytes 0-4095/4096", "4096"],
  ]) {
    const head = await requestMedia(streamUrl, { method: "HEAD", headers: { Range: range, Origin: "null" } });
    assert.equal(head.status, 206);
    assert.equal(head.headers.get("content-range"), expected);
    assert.equal(head.headers.get("content-length"), length);
    assert.equal(await head.text(), "");
  }
  for (const range of ["bytes=999999-1000000", "bytes=4-2", "bytes=1-2,3-4", "bytes=-0", "bytes=-", "items=0-2"]) {
    const invalid = await requestMedia(streamUrl, { headers: { Range: range } });
    assert.equal(invalid.status, 416, range);
    assert.equal(invalid.headers.get("content-range"), "bytes */4096");
    assert.equal(await invalid.text(), "");
  }
  const cross = await requestMedia(streamUrl, { headers: { Origin: "https://other.invalid" } });
  assert.equal(cross.status, 403);
  assert.equal(cross.headers.get("access-control-allow-origin"), null);
  const unknown = await requestMedia(new URL("/media/" + "x".repeat(43), streamUrl));
  assert.equal(unknown.status, 403);
  const post = await requestMedia(streamUrl, { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");
  await truncate(path, 0);
  const empty = await requestMedia(streamUrl);
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("content-length"), "0");
  assert.equal((await requestMedia(streamUrl, { headers: { Range: "bytes=0-1" } })).headers.get("content-range"), "bytes */0");
});

test("media authority confines paths, rejects leaf links and gates remote callers", async t => {
  const f = await fixture(t);
  const path = join(f.workspace, name);
  const link = join(f.workspace, "link.mp4");
  await writeFile(path, mp4);
  await symlink(path, link, "file");
  const core = (method: string, input: Record<string, unknown>, caller = host) =>
    f.core<LocalMediaStreamResponse>(method, input, caller);
  const issueLocal = (path: string) => core("media.issueLocalFileStream", { path }, written);
  const raw = join(tmpdir(), basename(f.root), "workspace", name);
  assert.equal(realpathSync(raw), path);
  assert.match((await issueLocal(raw)).streamUrl, /^http:\/\/127\.0\.0\.1:\d+\/media\/[\w-]{43}$/);
  await assert.rejects(core("media.issueWorkspaceStream", { ...workspaceInput, relativePath: "link.mp4" }), forbidden);
  await assert.rejects(issueLocal(link), forbidden);
  for (const folder of [join(f.workspace, ".git"), join(f.workspace, ".hikoo"), f.home, f.privateRoot, join(f.root, ".ssh")]) {
    await mkdir(folder, { recursive: true });
    const protectedFile = join(folder, "private.mp4");
    await writeFile(protectedFile, mp4);
    if (folder.startsWith(f.workspace)) {
      const input = { ...workspaceInput, relativePath: basename(folder) + "/private.mp4" };
      await assert.rejects(core("media.issueWorkspaceStream", input), forbidden);
      await assert.rejects(core("locations.openWorkspaceFile", input), forbidden);
    } else {
      await assert.rejects(issueLocal(protectedFile), forbidden);
      await assert.rejects(core("locations.openLocalFile", { path: protectedFile }), forbidden);
    }
  }
  const other = join(f.workspace, "other");
  await mkdir(other);
  await createWorkspace(f.home, { id: "other", name: "Other", rootPath: other, repos: [] });
  await writeFile(join(other, name), mp4);
  await assert.rejects(core("media.issueWorkspaceStream", { ...workspaceInput, relativePath: "other/" + name }), forbidden);
  await assert.rejects(core("media.issueLocalFileStream", { path }, library), forbidden);
  await assert.rejects(core("media.issueWorkspaceStream", workspaceInput, { callerKind: "plugin", callerId: "community.plugin" }), forbidden);
  for (const [method, input, error] of [
    ["media.issueWorkspaceStream", workspaceInput, openUnavailable],
    ["media.issueLocalFileStream", { path }, openUnavailable],
    ["locations.openWorkspaceFile", workspaceInput, openUnavailable],
    ["locations.openLocalFile", { path }, openUnavailable],
    ["locations.revealLocalFile", { path }, revealUnavailable],
  ] as const) await assert.rejects(core(method, input, remote), error);
});

test("workspace streaming and opening protect mount paths registered by either workspace", async t => {
  const f = await fixture(t);
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");
  const otherRoot = join(f.root, "other");
  const ownName = "本区 挂载", otherName = "他区 挂载";
  const ownMount = join(f.workspace, ownName), otherMount = join(f.workspace, otherName);
  const ownAlias = join(f.root, "own-mount-alias"), otherAlias = join(f.root, "other-mount-alias");
  for (const directory of [otherRoot, ownMount, otherMount]) await mkdir(directory);
  await symlink(ownMount, ownAlias, "junction");
  await symlink(otherMount, otherAlias, "junction");
  await writeWorkspaceFile(f.workspace, { ...(await readWorkspaceFile(f.workspace))!, mountedPaths: [ownAlias] });
  await createWorkspace(f.home, { id: "other", name: "Other", rootPath: otherRoot, repos: [], mountedPaths: [otherAlias] });
  for (const directory of [ownMount, otherMount]) await writeFile(join(directory, name), mp4);
  const attempts = [ownName, otherName].flatMap(mount => ["media.issueWorkspaceStream", "locations.openWorkspaceFile"]
    .map(method => ({ method, relativePath: mount + "/" + name })));
  const results = await Promise.allSettled(attempts.map(({ method, relativePath }) =>
    f.core(method, { ...workspaceInput, relativePath }, library)));
  assert.deepEqual(results.map((result, index) => ({ ...attempts[index],
    outcome: result.status === "rejected" ? result.reason.code : result.status })),
  attempts.map(attempt => ({ ...attempt, outcome: "FORBIDDEN" })));

  const path = join(f.workspace, name);
  await writeFile(path, mp4);
  const { streamUrl } = await f.core<LocalMediaStreamResponse>("media.issueWorkspaceStream", workspaceInput, library);
  assert.equal((await requestMedia(streamUrl)).status, 200);
  const { dev, ino } = await lstat(path, { bigint: true });
  const dispatch = t.mock.fn(async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    assert.equal(method, "shell.openWorkspaceFile");
    assert.equal(params?.path, path);
    assert.equal(params?.dev, String(dev));
    assert.equal(params?.ino, String(ino));
    assert.equal(params?.suppressOpen, true);
    return { opened: true } as T;
  });
  const locations = new WorkspaceLocations(f.home, { shellPeers: () => [{ call: dispatch }] }, f.privateRoot);
  assert.deepEqual(await locations.openWorkspace(workspaceInput), { opened: true });
  assert.equal(dispatch.mock.callCount(), 1);
});

test("local file actions accept platform path separators and reject traversal and leaf links", async t => {
  const f = await fixture(t);
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");
  const path = join(f.workspace, name);
  const link = join(f.workspace, "别名.mp4");
  await writeFile(path, mp4);
  await symlink(path, link, "file");
  const raw = (file: string) => process.platform === "win32"
    ? join(tmpdir(), basename(f.root), "workspace").replaceAll("\\", "/") + "/" + file
    : `${tmpdir()}//${basename(f.root)}/workspace//${file}`;
  const { streamUrl } = await f.core<LocalMediaStreamResponse>("media.issueLocalFileStream", { path: raw(name) }, written);
  assert.equal((await requestMedia(streamUrl)).status, 200);
  assert.deepEqual(await f.core("locations.openLocalFile", { path: raw(name) }, written), { opened: true });
  assert.deepEqual(await f.core("locations.revealLocalFile", { path: raw(name) }, written), { revealed: true });
  await assert.rejects(f.core("locations.openLocalFile", { path: raw("child/../" + name) }, written),
    { code: "INVALID_ARGUMENT" });
  await assert.rejects(f.core("locations.openLocalFile", { path: raw("别名.mp4") }, written), forbidden);
  await assert.rejects(f.core("media.issueLocalFileStream", { path: raw("别名.mp4") }, written), forbidden);
});

test("local media and desktop actions admit only safe secretary work and attachment files under home", async t => {
  const f = await fixture(t);
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");
  const item = join(f.home, "secretary", "items", "assistant"), work = join(item, "workspace");
  for (const dir of [work, join(item, "attachments", "media")]) {
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, mp4);
    const { streamUrl } = await f.core<LocalMediaStreamResponse>("media.issueLocalFileStream", { path }, written);
    assert.equal((await requestMedia(streamUrl)).status, 200);
    assert.deepEqual(await f.core("locations.openLocalFile", { path }, written), { opened: true });
    assert.deepEqual(await f.core("locations.revealLocalFile", { path }, written), { revealed: true });
  }
  const blocked = { code: "FORBIDDEN", details: { code: "LOCAL_FILE_PROTECTED" } };
  const vault = join(f.home, "vault"), link = join(work, "link.mp4"), alias = join(work, "alias");
  await mkdir(vault, { recursive: true });
  for (const path of [join(item, "SOUL.md"), join(item, "chat.jsonl"), join(vault, name), join(work, ".env")]) {
    await writeFile(path, mp4);
    await assert.rejects(f.core("locations.revealLocalFile", { path }, written), blocked);
  }
  await symlink(join(work, name), link, "file");
  await symlink(vault, alias, "junction");
  await assert.rejects(f.core("media.issueLocalFileStream", { path: link }, written), blocked);
  await assert.rejects(f.core("locations.openLocalFile", { path: join(alias, name) }, written), blocked);
  const path = join(work, "demo.sh");
  await writeFile(path, "echo demo");
  await assert.rejects(f.core("locations.openLocalFile", { path }, written), unsafe);
});

test("Windows file URI paths accept forward slashes and reject either form of traversal separator", () => {
  assert.equal(resolveLocalFilePath("C:/Users/本机/影片 # %.mp4", "win32"), "C:\\Users\\本机\\影片 # %.mp4");
  for (const path of ["C:/Users/../movie.mp4", "C:\\Users\\..\\movie.mp4", "C:movie.mp4", "C:/clip\x00.mp4"]) {
    assert.throws(() => resolveLocalFilePath(path, "win32"), { code: "INVALID_ARGUMENT" });
  }
});

test("file substitution and workspace lifecycle changes revoke already-issued streams", async t => {
  const f = await fixture(t);
  const path = join(f.workspace, name);
  const separate = join(f.root, "standalone.mp4");
  await writeFile(path, mp4);
  await writeFile(separate, mp4);
  const issueWorkspace = () => f.core<LocalMediaStreamResponse>("media.issueWorkspaceStream", workspaceInput, library);
  const { streamUrl: keeper } = await f.core<LocalMediaStreamResponse>("media.issueLocalFileStream", { path: separate }, written);
  const { streamUrl: forSymlink } = await issueWorkspace();
  await rename(path, path + ".prior");
  await symlink(separate, path, "file");
  assert.equal((await requestMedia(forSymlink)).status, 403);
  await unlink(path);
  await rename(path + ".prior", path);
  assert.equal((await requestMedia(forSymlink)).status, 403);
  const { streamUrl: forInode } = await issueWorkspace();
  await rename(path, path + ".prior");
  await writeFile(path, mp4);
  assert.equal((await requestMedia(forInode)).status, 403);
  const { streamUrl: forMissing } = await issueWorkspace();
  await unlink(path);
  assert.equal((await requestMedia(forMissing)).status, 404);
  await writeFile(path, mp4);
  for (const [event, payload] of [
    ["hikoo.library-of-ai.changed", { workspaceId: "project", archived: true }],
    ["hikoo.as-ai-has-written.workspaceArchived", { workspaceId: "project" }],
    ["hikoo.library-of-ai.changed", { workspaceId: "project", removed: true }],
  ] as const) {
    const { streamUrl } = await issueWorkspace();
    if ("removed" in payload) await removeResource(f.home, "workspace", "project");
    f.runtime.emitEvent(event, payload);
    assert.equal((await requestMedia(streamUrl)).status, 403);
    assert.equal((await requestMedia(keeper)).status, 200);
  }
  await assert.rejects(issueWorkspace(), { code: "NOT_FOUND" });
});

test("system open guards run before desktop dispatch and reject high-risk files", async t => {
  const f = await fixture(t);
  setTestEnv(t, "HIKOO_DISABLE_EXTERNAL_OPEN", "1");
  const core = (method: string, input: Record<string, unknown>) => f.core(method, input, host);
  const run = async (name: string, content: string | Buffer) => {
    const path = join(f.workspace, name);
    await writeFile(path, content);
    await assert.rejects(core("locations.openLocalFile", { path }), unsafe);
    await assert.rejects(core("locations.openWorkspaceFile", { ...workspaceInput, relativePath: name }), unsafe);
  };
  for (const name of ["demo.command", "demo.sh", "demo.exe", "demo.webloc", "README"]) await run(name, "ordinary data");
  for (const signature of ["2321", "feedfacf", "7f454c46", "4d5a"]) await run("demo.mp4", Buffer.from(signature, "hex"));
  for (const [name, text] of [["fake.mp4", "<html><script>"], ["fake.mp3", "ID3 hello world"]]) {
    const path = join(f.workspace, name);
    await writeFile(path, text);
    await assert.rejects(core("media.issueWorkspaceStream", { ...workspaceInput, relativePath: name }), { code: "NOT_SUPPORTED" });
    await assert.rejects(core("media.issueLocalFileStream", { path }), { code: "NOT_SUPPORTED" });
  }
  const dir = join(f.workspace, "Editor.app");
  const link = join(f.workspace, "link.txt");
  const path = join(f.workspace, name);
  const ancestor = join(f.root, "alias");
  await mkdir(dir);
  await writeFile(path, mp4);
  await symlink(f.workspace, ancestor, "junction");
  await symlink(path, link, "file");
  await assert.rejects(core("locations.openLocalFile", { path: dir }), forbidden);
  await assert.rejects(core("locations.openLocalFile", { path: link }), forbidden);
  await assert.rejects(core("locations.revealLocalFile", { path: link }), forbidden);
  await assert.rejects(core("locations.openLocalFile", { path: path + "\x00" }), { code: "INVALID_ARGUMENT" });
  assert.deepEqual(await core("locations.openLocalFile", { path: join(ancestor, name) }), { opened: true });
  assert.deepEqual(await core("locations.openWorkspaceFile", workspaceInput), { opened: true });
  assert.deepEqual(await core("locations.revealLocalFile", { path }), { revealed: true });
  const canceled = { opened: false, canceled: true };
  const call = async <T>(_method: string, params?: Record<string, unknown>): Promise<T> => {
    assert.equal(params?.chooseApp, true);
    return canceled as T;
  };
  const locations = new WorkspaceLocations(f.home, { shellPeers: () => [{ call }] }, f.privateRoot);
  assert.deepEqual(await locations.openWorkspace({ ...workspaceInput, chooseApp: true }), canceled);
  assert.deepEqual(await locations.openLocal({ path, chooseApp: true }), canceled);
  await assert.rejects(locations.openLocal({ path, chooseApp: "yes" }), { code: "INVALID_ARGUMENT" });
  delete process.env.HIKOO_DISABLE_EXTERNAL_OPEN;
  await assert.rejects(core("locations.openWorkspaceFile", workspaceInput), openUnavailable);
  await assert.rejects(core("locations.openLocalFile", { path }), openUnavailable);
  await assert.rejects(core("locations.revealLocalFile", { path }), revealUnavailable);
});

test("cancelled media transfers close their descriptor and permit a subsequent seek", { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const path = join(f.workspace, name);
  await writeFile(path, mp4);
  await truncate(path, 64 * 1024 * 1024);
  const { streamUrl } = await f.core<LocalMediaStreamResponse>("media.issueWorkspaceStream", workspaceInput);
  const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
  const open = fs.open;
  let closed!: () => void;
  const descriptorClosed = new Promise<void>(resolve => { closed = resolve; });
  const opened = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = await open(...args);
    if (args[0] === path) {
      const close = file.close.bind(file);
      file.close = async () => { await close(); closed(); };
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => { opened.mock.restore(); syncBuiltinESMExports(); });
  await new Promise<void>((resolve, reject) => {
    get(streamUrl, { agent: false }, response => {
      response.once("data", () => response.destroy());
      response.once("close", resolve);
    }).once("error", reject);
  });
  await descriptorClosed;
  const seek = await requestMedia(streamUrl, { headers: { Range: "bytes=-16" } });
  assert.equal(seek.status, 206);
  assert.equal(seek.headers.get("content-range"), "bytes 67108848-67108863/67108864");
  assert.equal((await seek.arrayBuffer()).byteLength, 16);
});

test("grants expire, respect the lifetime cap and LRU limit, and close the listener", async t => {
  const f = await setupSessions(t);
  const path = join(f.workspace, name);
  await writeFile(path, mp4);
  const { dev, ino, size } = await lstat(path, { bigint: true });
  const media = { canonicalPath: path, dev, ino, size: Number(size), mimeType: "video/mp4" } as const;
  let now = 0;
  const server = new LocalMediaServer(() => now);
  t.after(() => server.dispose());
  const { streamUrl: first } = await server.issue(media);
  now += 16 * 60_000;
  assert.equal((await requestMedia(first, { method: "HEAD" })).status, 403);
  const { streamUrl: touched } = await server.issue(media);
  const { streamUrl: evicted } = await server.issue(media);
  const age = await Promise.all(Array.from({ length: 254 }, () => server.issue(media)));
  assert.equal((await requestMedia(touched, { method: "HEAD" })).status, 200);
  await server.issue(media);
  assert.equal((await requestMedia(evicted, { method: "HEAD" })).status, 403);
  for (let i = 0; i < 8; i++) {
    now += 14 * 60_000;
    assert.equal((await requestMedia(touched, { method: "HEAD" })).status, 200);
  }
  now += 9 * 60_000;
  assert.equal((await requestMedia(touched, { method: "HEAD" })).status, 403);
  const { streamUrl: restarted } = await server.issue(media);
  assert.equal((await requestMedia(restarted, { method: "HEAD" })).status, 200);
  await server.dispose();
  await assert.rejects(requestMedia(restarted), { code: "ECONNREFUSED" });
  assert.ok(age.every(({ streamUrl }) => new URL(streamUrl).port === new URL(touched).port));
});

test("W17-D2-07 a progressing transfer keeps its grant past the original idle deadline", async t => {
  const f = await setupSessions(t), path = join(f.workspace, name);
  await writeFile(path, Buffer.alloc(3 * 64 * 1024));
  const { dev, ino, size } = await lstat(path, { bigint: true });
  let now = 0;
  const server = new LocalMediaServer(() => now);
  t.after(() => server.dispose());
  const { streamUrl } = await server.issue({ canonicalPath: path, dev, ino, size: Number(size), mimeType: "video/mp4" });
  const write = ServerResponse.prototype.write;
  t.mock.method(ServerResponse.prototype, "write", function (this: ServerResponse, ...args: Parameters<typeof write>) {
    now = 14 * 60_000;
    return write.apply(this, args);
  }, { times: 1 });
  assert.equal((await requestMedia(streamUrl)).status, 200);
  now = 16 * 60_000;
  assert.equal((await requestMedia(streamUrl, { headers: { Range: "bytes=0-1" } })).status, 206);
});
