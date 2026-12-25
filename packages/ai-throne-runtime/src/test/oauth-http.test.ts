import * as assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { ConnectionOptions } from "node:tls";
import { oauthRequest } from "../oauth-http.js";

test("proxied OAuth requests send the endpoint Host and preserve caller headers", { timeout: 10_000 }, async t => {
  const endpoint = "oauth.example.invalid";
  const tls = createRequire(import.meta.url)("node:tls") as typeof import("node:tls");
  const tlsConnect = t.mock.method(tls, "connect", ({ socket, servername, rejectUnauthorized }: ConnectionOptions) => {
    assert.ok(socket);
    assert.equal(servername, endpoint);
    assert.equal(rejectUnauthorized, true);
    queueMicrotask(() => socket.emit("secureConnect"));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => { tlsConnect.mock.restore(); syncBuiltinESMExports(); });

  const hosts: string[][] = [], authorities: Array<string | undefined> = [];
  const proxy = createServer((request, response) => {
    hosts.push(request.rawHeaders.filter((_value, i, headers) => i % 2 === 1 && headers[i - 1].toLowerCase() === "host"));
    response.writeHead(204).end();
  });
  proxy.on("connect", (request, socket) => {
    authorities.push(request.url);
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    proxy.emit("connection", socket);
  });
  await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { proxy.close(() => resolve()); proxy.closeAllConnections(); }));

  const url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const cases: Array<{ host: string; headers?: Record<string, string> }> = [
    { host: endpoint, headers: undefined },
    { host: `${endpoint}:8443`, headers: undefined },
    { host: endpoint, headers: { Host: "custom.example.invalid" } },
    { host: endpoint, headers: { hOsT: "another.example.invalid" } },
  ];
  for (const { host, headers } of cases) {
    assert.deepEqual(await oauthRequest(`https://${host}/token`, { proxy: url, headers, timeoutMs: 2_000 }), { status: 204, body: "" });
  }
  assert.deepEqual(authorities, [`${endpoint}:443`, `${endpoint}:8443`, `${endpoint}:443`, `${endpoint}:443`]);
  assert.deepEqual(hosts, [[endpoint], [`${endpoint}:8443`], ["custom.example.invalid"], ["another.example.invalid"]]);
});
