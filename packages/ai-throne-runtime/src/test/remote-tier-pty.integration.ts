import * as assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  supportsEmbeddedTerminal, type RemoteSessionInfo, type TerminalAttachResult, type TerminalDataEvent,
} from "@hikoo-core/ai-law-contracts";
import { generateMobileSigningKey } from "@hikoo-core/ai-tide-core";
import { PtyManager } from "../pty-manager.js";
import type { TerminalPeer } from "../pty-session.js";
import { RemoteAssetStore } from "../remote-assets.js";
import { RemoteNodeGateway } from "../remote-node-gateway.js";
import { RemoteThroneClient } from "../remote-throne-client.js";
import { TerminalService } from "../terminal-service.js";
import { temporaryDirectory } from "./daemon-fixture.js";

test("a real Relay to LAN upgrade reattaches the same terminal once and keeps input and output live", { timeout: 95_000 }, async t => {
  assert.ok(supportsEmbeddedTerminal(process.platform), "Run this integration on macOS or Linux.");
  const relayUrl = process.env.HIKOO_TEST_RELAY_URL;
  const port = Number(process.env.HIKOO_TEST_GATEWAY_PORT);
  assert.ok(relayUrl && Number.isInteger(port) && port > 0 && port <= 65_535, "Supply the registered Relay URL and gateway port.");
  const root = await temporaryDirectory(t, "remote-tier-");
  const home = join(root, "Open Data", "Hikoo Home"), privateRoot = join(root, "Application Support", "Hikoo");
  await mkdir(home, { recursive: true });
  await mkdir(privateRoot, { recursive: true });
  const helper = join(root, "pipe-helper");
  await writeFile(helper, '#!/bin/sh\nshift 4\nexec "$@"\n', { mode: 0o700 });
  const pty = new PtyManager(helper);
  t.after(() => pty.disposeAll());
  const terminal = new TerminalService({
    pty, shellOnline: () => true, publish() {},
    chase: { tuiConnection: async () => null, tuiPlan: () => undefined, reserveTui: () => () => undefined },
  }, { plan: async () => assert.fail("Unexpected session plan"),
    touchStandaloneRecord: async () => assert.fail(), requireCurrentTuiPermission: async () => assert.fail("Unexpected session permission check") },
  privateRoot, () => assert.fail("Unexpected adapter lookup"), caller => caller?.callerKind === "host").methods();
  const events = new EventEmitter();
  const attachments: TerminalPeer[] = [];
  const assets = new RemoteAssetStore({ avatarsDir: join(home, "avatars"), plugin: () => undefined });
  const signingKey = generateMobileSigningKey();
  const gateway = await RemoteNodeGateway.open({ privateRoot, hikooHome: home, assets, signingKey: async () => signingKey,
    async invoke(method, params, connectionId) {
      assert.equal(method, "throne.call");
      assert.equal(params.id, "vortex.core");
      const operation = params.method;
      assert.ok(operation === "terminal.attach" || operation === "terminal.write" || operation === "terminal.ack");
      const terminalPeer = { connectionId, webContentsId: 7 };
      if (operation === "terminal.attach") attachments.push(terminalPeer);
      return terminal[operation](params.params as Record<string, unknown>, { callerId: "host", callerKind: "host", terminalPeer });
    },
    detachPeer(peer) {
      pty.detachPeer(peer);
      events.emit(peer.connectionId);
    },
  });
  t.after(() => gateway.stop());
  t.after(pty.onData((event, owner, peer) => gateway.observe("terminal.data", event, owner, peer)));
  const status = await gateway.configUpdate({ enabled: true, listenHost: "0.0.0.0", port, relayUrl });
  assert.ok(status.endpoints.lan.length, "This host must advertise a reachable LAN address.");
  for (let i = 0; i < 60 && (await gateway.configGet()).relayState !== "connected"; i++) await delay(50);
  assert.equal((await gateway.configGet()).relayState, "connected");

  const clientOptions = { identity: generateMobileSigningKey(), cacheRoot: join(root, "Asset Cache") };
  const seed = await RemoteThroneClient.pair((await gateway.createPairing()).code, clientOptions);
  const profile = seed.profile;
  seed.close();
  // A saved Relay-only profile learns the real LAN address from session.info on its first connection.
  const client = await RemoteThroneClient.connect({ ...profile, endpoints: { lan: [], privateNet: [], relayUrl } }, clientOptions);
  t.after(() => client.close());
  const currentTier = async () => (await client.request<RemoteSessionInfo>("remote.session.info")).tier;
  assert.equal(client.target.tier, "relay");
  assert.equal(await currentTier(), "relay");
  const { terminalId } = await pty.open({ cwd: home, meta: { workbench: true }, command: process.execPath, args: ["-e", [
    'require("node:fs").createReadStream("", { fd: 3 }).once("end", () => process.exit(0)).resume();',
    'process.stdin.on("data", data => process.stdout.write("echo:" + data));',
    "process.stderr.end();",
  ].join("\n")] });
  let reconnects = 0;
  t.after(client.onEvent((topic, payload, _owner, view) => {
    if (topic === "throne.reconnected") {
      reconnects++;
      events.emit("reconnected");
    } else if (topic === "terminal.data") events.emit("data", payload, view);
  }));
  const attach = () => client.request<TerminalAttachResult>("throne.call", { id: "vortex.core", method: "terminal.attach", params: { terminalId } });
  const call = (method: string, params: Record<string, unknown>) => client.call("vortex.core", method, { terminalId, ...params });
  async function echo(attachId: string, text: string) {
    const ready = once(events, "data", { signal: AbortSignal.timeout(5_000) });
    const [[packet, view]] = await Promise.all([ready, call("terminal.write", { attachId, data: text })]);
    const data = packet as TerminalDataEvent;
    assert.deepEqual([data.terminalId, data.attachId, data.data, view], [terminalId, attachId, "echo:" + text, 7]);
    await call("terminal.ack", { attachId, bytes: Buffer.byteLength(data.data) });
  }

  const initial = await attach();
  assert.ok(initial.attachId);
  const [oldPeer] = attachments;
  const change = once(events, "reconnected", { signal: AbortSignal.timeout(72_000) });
  void change.catch(() => {});
  await echo(initial.attachId, "relay");
  const oldClosed = once(events, oldPeer.connectionId, { signal: AbortSignal.timeout(76_000) });
  void oldClosed.catch(() => {});
  await change;
  assert.equal(client.target.tier, "lan");
  assert.equal(await currentTier(), "lan");
  const resumed = await attach();
  assert.ok(resumed.attachId && resumed.attachId !== initial.attachId);
  assert.equal(resumed.session.terminalId, terminalId);
  assert.match(resumed.replay, /echo:relay/);
  await oldClosed;
  assert.equal(pty.ownsAttachment(terminalId, initial.attachId, oldPeer), false);
  assert.notEqual(attachments[1].connectionId, oldPeer.connectionId);
  await assert.rejects(call("terminal.write", { attachId: initial.attachId, data: "stale" }), { code: "FORBIDDEN" });
  await echo(resumed.attachId, "lan");
  assert.equal(reconnects, 1);
  assert.equal(attachments.length, 2);
  t.diagnostic("Real Relay and LAN links carried bidirectional terminal I/O; one reconnect, one new attachment, old peer released.");
});
