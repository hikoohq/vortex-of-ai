import * as assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { connect } from "node:net";
import { test } from "node:test";
import { isPathWithin, JsonRpcPeer, LineTransport } from "@hikoo-core/ai-tide-core";
import { protocolMajor } from "../client.js";
import { servicePaths } from "../local-security.js";
import { sandbox } from "./daemon-fixture.js";

test("the open discovery token admits only cli callers; host roles need the private token", async t => {
  const f = await sandbox(t);
  await (await f.start()).ready;
  const paths = await servicePaths(f.home);
  assert.equal(isPathWithin(paths.home, paths.hostToken), false);
  if (process.platform !== "win32") assert.equal((await stat(paths.hostToken)).mode & 0o777, 0o600);
  const discovery = JSON.parse(await readFile(paths.discovery, "utf8")) as { token: string; endpoint: string };
  const hostToken = (JSON.parse(await readFile(paths.hostToken, "utf8")) as { token: string }).token;
  assert.notEqual(hostToken, discovery.token);
  const auth = async (params: Record<string, unknown>) => {
    const socket = connect(discovery.endpoint);
    t.after(() => { socket.destroy(); });
    await new Promise<void>((ok, fail) => { socket.once("connect", ok); socket.once("error", fail); });
    const peer = new JsonRpcPeer(new LineTransport({ input: socket, output: socket, onClose: () => socket.destroy() }));
    return peer.call("auth", { protocol: protocolMajor, token: discovery.token, ...params }, 4000);
  };
  for (const role of ["control", "shell"]) await assert.rejects(auth({ role }), { code: "FORBIDDEN" });
  // Each role presents its own token: the host token does not stand in for the open one.
  await assert.rejects(auth({ role: "cli", clientId: "cli/host-auth-test", token: hostToken }), { code: "FORBIDDEN" });
  assert.equal(await auth({ role: "cli", clientId: "cli/host-auth-test" }), true);
  assert.equal(await auth({ role: "control", token: hostToken }), true);
  const control = await f.connect("control");
  assert.ok(Array.isArray((await control.getPluginInventory()).plugins));
});
