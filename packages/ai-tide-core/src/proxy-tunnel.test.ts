import * as assert from "node:assert/strict";
import { promises as dns } from "node:dns";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test, type TestContext } from "node:test";
import type { ConnectionOptions } from "node:tls";
import { probeProxyEndpoint } from "./egress-proxy.js";
import { openProxyConnection, type ProxyAuthCredentials, type ResolvedProxyConfig } from "./proxy-tunnel.js";

const loopback = "127.0.0.1";
const targetHost = "unresolvable.invalid";
const httpTarget = `http://${targetHost}/`;
const httpsTarget = `https://${targetHost}/`;
const noAuthGreeting = Buffer.from([0x05, 0x01, 0x00]);
const withAuthGreeting = Buffer.from([0x05, 0x02, 0x00, 0x02]);
const noAuth = Buffer.from([0x05, 0x00]);
const passwordAuth = Buffer.from([0x05, 0x02]);

async function listen(t: TestContext, server: Server): Promise<number> {
  const sockets = new Set<Socket>();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
  });
  t.after(async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  server.listen(0, loopback);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}

type SocksStep = [request: Buffer, reply: Buffer | ((socket: Socket) => void)];

function socksProxy(t: TestContext, ...steps: SocksStep[]): Promise<number> {
  return listen(t, createServer(socket => {
    let pending: Buffer = Buffer.alloc(0), index = 0;
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const [request, reply] = steps[index];
      if (pending.length < request.length) return;
      assert.deepEqual(pending, request);
      pending = Buffer.alloc(0);
      if (++index === steps.length) socket.off("data", onData);
      if (typeof reply === "function") reply(socket);
      else socket.write(reply);
    };
    socket.on("data", onData);
  }));
}

function socksConnect(atyp: number, address: Buffer, port: number): Buffer {
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), address, Buffer.from([port >> 8, port & 0xff])]);
}

function socksDomain(host: string, port: number): Buffer {
  const bytes = Buffer.from(host, "utf8");
  return socksConnect(0x03, Buffer.concat([Buffer.from([bytes.length]), bytes]), port);
}

function tunnelTo(port: number): (socket: Socket) => void {
  return socket => {
    const target = connect(port, loopback);
    target.on("error", () => socket.destroy());
    socket.once("close", () => target.destroy());
    target.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      socket.pipe(target).pipe(socket);
    });
  };
}

function proxy(protocol: string, port: number, auth?: ProxyAuthCredentials): ResolvedProxyConfig {
  return { mode: "custom", url: `${protocol}://${loopback}:${port}`, auth };
}

function probe(config: ResolvedProxyConfig, targetUrl = httpTarget, timeoutMs = 2_000) {
  return probeProxyEndpoint(config, { targetUrl, timeoutMs });
}

test("proxy probes serialize the target Host and keep forward proxy authorization", async t => {
  const tls = createRequire(import.meta.url)("node:tls") as typeof import("node:tls");
  const tlsConnect = t.mock.method(tls, "connect", ({ socket, servername, rejectUnauthorized }: ConnectionOptions) => {
    assert.ok(socket);
    assert.equal(servername, targetHost);
    assert.equal(rejectUnauthorized, true);
    queueMicrotask(() => socket.emit("secureConnect"));
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => { tlsConnect.mock.restore(); syncBuiltinESMExports(); });

  const requests: Array<{ url: string | undefined; method: string | undefined; hosts: string[]; auth: string | undefined }> = [];
  const server = createHttpServer((request, response) => {
    const hosts = request.rawHeaders.filter((_value, i, headers) => i % 2 === 1 && headers[i - 1].toLowerCase() === "host");
    requests.push({ url: request.url, method: request.method, hosts, auth: request.headers["proxy-authorization"] });
    response.writeHead(204).end();
  });
  server.on("connect", (_request, socket) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    server.emit("connection", socket);
  });
  const config = proxy("http", await listen(t, server), { username: "probe", password: "test" });
  const httpsCustom = `https://${targetHost}:8443/`;
  for (const target of [httpsTarget, httpsCustom, httpTarget]) {
    assert.equal((await probe(config, target)).statusCode, 204);
  }
  assert.deepEqual(requests, [
    { url: "/", method: "HEAD", hosts: [targetHost], auth: undefined },
    { url: "/", method: "HEAD", hosts: [`${targetHost}:8443`], auth: undefined },
    { url: httpTarget, method: "HEAD", hosts: [targetHost], auth: "Basic " + Buffer.from("probe:test").toString("base64") },
  ]);
});

test("both SOCKS5 schemes send the original domain to the proxy without local DNS", async t => {
  const lookup = t.mock.method(dns, "lookup", () => { throw new Error("Unexpected local DNS lookup"); });
  syncBuiltinESMExports();
  t.after(() => { lookup.mock.restore(); syncBuiltinESMExports(); });
  const target = await listen(t, createHttpServer((request, response) => {
    assert.equal(request.method, "HEAD");
    response.writeHead(204).end();
  }));
  for (const protocol of ["socks5", "socks5h"]) {
    for (const host of [targetHost, "fake-ip.test"]) {
      const port = await socksProxy(t, [noAuthGreeting, noAuth], [socksDomain(host, target), tunnelTo(target)]);
      const result = await probe(proxy(protocol, port), `http://${host}:${target}/`);
      assert.equal(result.ok, true);
      assert.equal(result.statusCode, 204);
    }
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test("both SOCKS5 schemes encode IPv4 and IPv6 literals as address bytes", async t => {
  const target = await listen(t, createHttpServer((_request, response) => response.writeHead(204).end()));
  for (const [host, atyp, bytes] of [
    [loopback, 0x01, Buffer.from([127, 0, 0, 1])],
    ["[::1]", 0x04, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])],
  ] as const) {
    for (const protocol of ["socks5", "socks5h"]) {
      const port = await socksProxy(t, [noAuthGreeting, noAuth], [socksConnect(atyp, bytes, target), tunnelTo(target)]);
      assert.equal((await probe(proxy(protocol, port), `http://${host}:${target}/`)).statusCode, 204);
    }
  }
});

test("a stalled proxy and an earlier client deadline report timeout", async t => {
  const config = proxy("socks5", await listen(t, createServer()));
  assert.deepEqual(await probe(config, httpTarget, 30), { ok: false, error: "Proxy connection timed out." });
  await assert.rejects(openProxyConnection(new URL(httpTarget), config, 2_000, AbortSignal.timeout(30)),
    { kind: "timeout", timedOut: true, abortedByClient: false });
});

test("proxy authentication failures get a fixed message across HTTP and SOCKS5", async t => {
  const auth = { username: "probe-user", password: "probe-password" };
  const http = createHttpServer((_request, response) => response.writeHead(407).end());
  http.on("connect", (_request, socket) => socket.end("HTTP/1.1 407 Auth Required\r\n\r\n"));
  const httpPort = await listen(t, http);
  const forward = await probe(proxy("http", httpPort, auth));
  assert.equal(forward.statusCode, 407);
  assert.equal(typeof forward.latencyMs, "number");

  const username = Buffer.from(auth.username), password = Buffer.from(auth.password);
  const login = Buffer.concat([Buffer.from([0x01, username.length]), username, Buffer.from([password.length]), password]);
  const methodDenied = await socksProxy(t, [withAuthGreeting, Buffer.from([0x05, 0xff])]);
  const missingAuth = await socksProxy(t, [noAuthGreeting, passwordAuth]);
  const passwordDenied = await socksProxy(t, [withAuthGreeting, passwordAuth], [login, Buffer.from([0x01, 0x01])]);
  const results = [forward, await probe(proxy("http", httpPort, auth), httpsTarget),
    await probe(proxy("socks5", methodDenied, auth)), await probe(proxy("socks5", missingAuth)),
    await probe(proxy("socks5", passwordDenied, auth))];
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.error, "Proxy authentication failed.");
  }
});

test("HTTP CONNECT, SOCKS5 and TLS handshake errors get a fixed rejection message", async t => {
  const rejected = { ok: false, error: "Proxy handshake rejected." };
  for (const status of [403, 502]) {
    const http = createHttpServer((_request, response) => response.writeHead(status).end());
    http.on("connect", (_request, socket) => socket.end(`HTTP/1.1 ${status} Rejected\r\n\r\n`));
    const port = await listen(t, http);
    assert.deepEqual(await probe(proxy("http", port), httpsTarget), rejected);
    const forward = await probe(proxy("http", port));
    assert.equal(forward.statusCode, status);
    assert.equal(forward.error, "Proxy test returned an HTTP error.");
  }
  const badGreeting = await socksProxy(t, [noAuthGreeting, Buffer.from([0x04, 0x00])]);
  const rulesetDenied = await socksProxy(t, [noAuthGreeting, noAuth],
    [socksDomain(targetHost, 80), Buffer.from([0x05, 0x02, 0x00, 0x01])]);
  assert.deepEqual(await probe(proxy("socks5", badGreeting)), rejected);
  assert.deepEqual(await probe(proxy("socks5", rulesetDenied)), rejected);

  const tls = await listen(t, createServer(socket => socket.once("data", () => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"))));
  assert.deepEqual(await probe(proxy("https", tls)), rejected);
});

test("proxy TCP refusal and SOCKS5 destination refusal report unreachable", async t => {
  const unreachable = { ok: false, error: "Could not reach the test endpoint through this proxy." };
  const server = createServer();
  const closedPort = await listen(t, server);
  server.close();
  await once(server, "close");
  assert.deepEqual(await probe(proxy("http", closedPort)), unreachable);

  const port = await socksProxy(t, [noAuthGreeting, noAuth],
    [socksDomain(targetHost, 80), Buffer.from([0x05, 0x05, 0x00, 0x01])]);
  assert.deepEqual(await probe(proxy("socks5", port)), unreachable);
});
