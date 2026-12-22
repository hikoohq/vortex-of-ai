import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, sign, type KeyObject } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { PLUGIN_MANIFEST_VERSION, PLUGIN_PROTOCOL_MAJOR, type OfficialPrivilege, type PluginManifest } from "@hikoo-core/ai-law-contracts";
import { ThroneClient, type ClientRole } from "../client.js";
import { startThroneDaemon } from "../daemon.js";

let ptyProbe: ReturnType<typeof spawnSync> | undefined;
export function skipIfOuterSandboxBlocksPty(t: TestContext) {
  const helper = fileURLToPath(new URL("../hikoo-pty-helper", import.meta.url));
  ptyProbe ??= spawnSync(helper, ["80", "24", "3", "--", "/usr/bin/true"], { stdio: ["ignore", "ignore", "pipe", "pipe"], timeout: 3000 });
  if (ptyProbe.error) throw ptyProbe.error;
  if (ptyProbe.status === 125) {
    t.skip("Outer sandbox blocks openpty");
    return true;
  }
  assert.equal(ptyProbe.status, 0, "The PTY helper probe failed");
  return false;
}

export async function temporaryDirectory(t: TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

export async function listenLoopback(t: TestContext, server: Server) {
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

export function setTestEnv(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

export async function sandbox(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "vc-")), home = join(root, "home");
  setTestEnv(t, "HIKOO_PRIVATE_HOME", join(root, "private"));
  let daemon: Awaited<ReturnType<typeof startThroneDaemon>>;
  const clients: ThroneClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await daemon?.stop();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root, home,
    async start(options: Omit<NonNullable<Parameters<typeof startThroneDaemon>[0]>, "home"> = {}, retries = 0) {
      await daemon?.stop();
      const start = () => startThroneDaemon({ ...options, home });
      daemon = await start();
      for (let i = 0; !daemon && i < retries; i++) {
        await delay(25);
        daemon = await start();
      }
      assert.ok(daemon);
      return daemon;
    },
    async connect(role: ClientRole, clientId?: string, standalone?: boolean) {
      const client = await ThroneClient.connect({ home, role, clientId, standalone, autoSpawn: false, waitForService: role === "shell" });
      clients.push(client);
      return client;
    },
  };
}

export async function writePluginFixture(dir: string, fields: Partial<PluginManifest> & Pick<PluginManifest, "id">, activate: string) {
  const manifest: PluginManifest = { name: fields.id, version: "1.0.0", kind: "capability",
    manifestVersion: PLUGIN_MANIFEST_VERSION, protocolMajor: PLUGIN_PROTOCOL_MAJOR, entry: { module: "index.mjs" }, ...fields };
  const metadata = JSON.stringify(manifest);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "plugin.json"), metadata);
  await writeFile(join(dir, "index.mjs"), `export default { manifest: ${metadata}, activate: ${activate} };`);
  return manifest;
}

export async function bundledFakeAdapter(root: string, configure = "") {
  const dir = join(root, "bundled");
  await writePluginFixture(dir, { id: "vortex.a3-test-adapter", name: "Bundled adapter", kind: "harness-adapter" }, `async ctx => {
    const { serveHarnessAdapter } = await import(${JSON.stringify(import.meta.resolve("@hikoo-core/ai-tide-core/adapter"))});
    const { FakeAdapter } = await import(${JSON.stringify(new URL("./fake-adapter.js", import.meta.url).href)});
    const adapter = new FakeAdapter(${JSON.stringify(dir)});
    ${configure}
    return serveHarnessAdapter(adapter, ctx);
  }`);
  return dir;
}

export async function packRelease(root: string, pluginId: string, version: string, key: KeyObject,
  capability?: string, activate = `() => ({ methods: { probe: () => ${JSON.stringify(version)} } })`, privileges?: readonly OfficialPrivilege[],
  kind?: PluginManifest["kind"]) {
  const dir = join(root, `${pluginId}-${version}`);
  await writePluginFixture(dir, {
    id: pluginId, version,
    ...(kind && { kind }),
    capabilities: capability ? [{ name: capability, version: 1 }] : [], privileges: privileges && [...privileges],
  }, activate);
  const source = dir + ".tar.gz", signaturePath = source + ".signature.json";
  await create({ cwd: dir, file: source, gzip: true }, ["plugin.json", "index.mjs"]);
  const sha256 = createHash("sha256").update(await readFile(source)).digest("hex");
  const statement = { pluginId, version, target: "any", sha256 };
  const signature = { ...statement, signature: sign(null, Buffer.from(JSON.stringify(statement)), key).toString("base64") };
  await writeFile(signaturePath, JSON.stringify(signature));
  return { source, signature, signaturePath };
}
