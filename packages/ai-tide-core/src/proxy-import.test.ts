import * as assert from "node:assert/strict";
import { test } from "node:test";
import { parseProxyImport } from "./proxy-import.js";

const uuid = "00000000-0000-4000-8000-000000000001";
const fakeKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const password = "demo-pass-placeholder";
const b64 = (value: string) => Buffer.from(value).toString("base64url");

test("W2-30 YAML and JSON report TLS SOCKS5 and retain plaintext entries", t => {
  const endpoint = { server: "proxy.example.test", port: 1080, username: "demo", password };
  const options = [{ tls: true }, { tls: "tls" }, { security: "tls" }, { "reality-opts": {} }];
  const documents = [
    "proxies:\n  - {type: socks5, server: proxy.example.test, port: 1080, tls: true}\n"
      + "  - {name: Plain, type: socks5, server: proxy.example.test, port: 1080, tls: false, udp: true, skip-cert-verify: false}",
    JSON.stringify({ nodes: [...options.map(option => ({ ...endpoint, protocol: "socks5h", ...option })),
      { ...endpoint, protocol: "socks5h", name: "Plain" }] }),
    JSON.stringify({ listeners: [{ ...endpoint, type: "socks", tls: true }, { ...endpoint, type: "socks", name: "Plain", tls: false }] }),
  ];
  for (const [index, document] of documents.entries()) {
    const { nodes, skippedUnsupported: skipped } = parseProxyImport(document);
    t.diagnostic(JSON.stringify({ names: nodes.map(({ node }) => node.name), skipped }));
    assert.deepEqual(nodes.map(({ node }) => node.name), ["Plain"]);
    assert.deepEqual(skipped.map(row => row.reasonCode), Array(index === 1 ? options.length : 1).fill("KERNEL_PROTOCOL_UNSUPPORTED"));
    assert.ok(skipped.every(row => /TLS over SOCKS5/.test(row.reason)));
    assert.doesNotMatch(JSON.stringify(skipped), new RegExp(password));
  }
});

test("W2-30 URI aliases and transport parameters report unsupported TLS SOCKS5", t => {
  const endpoint = "demo:" + password + "@proxy.example.test:1080";
  const aliases = ["socks5s", "socks5+tls", "socks5h+tls", "socks+tls"].map(scheme => scheme + "://" + endpoint);
  const result = parseProxyImport([...aliases, ...["tls=1", "tls=true", "tls=tls", "security=reality"]
    .map(query => "socks5://" + endpoint + "?" + query), "socks5://" + endpoint + "?tls=false&security=none#Plain"].join("\n"));
  t.diagnostic(JSON.stringify({ names: result.nodes.map(({ node }) => node.name), skipped: result.skippedUnsupported }));
  assert.deepEqual(result.nodes.map(({ node }) => node.name), ["Plain"]);
  assert.deepEqual(result.skippedUnsupported.map(row => row.reasonCode), Array(8).fill("KERNEL_PROTOCOL_UNSUPPORTED"));
  assert.ok(result.skippedUnsupported.every(row => /TLS over SOCKS5/.test(row.reason)));
  assert.doesNotMatch(JSON.stringify(result.skippedUnsupported), new RegExp(password));
});

test("W2-30 B7 TLS flags have the same result in structured SOCKS and SOCKS URIs", () => {
  const options = ["yes", "ON", "false", undefined];
  const structured = parseProxyImport(JSON.stringify({ proxies: options.map((tls, index) => ({
    type: "socks5", server: "proxy.example.test", port: 1080 + index, tls,
  })) }));
  const uri = parseProxyImport(options.map((tls, index) => "socks5://proxy.example.test:" + (1080 + index)
    + (tls === undefined ? "" : "?tls=" + tls)).join("\n"));
  for (const result of [structured, uri]) {
    assert.deepEqual(result.skippedUnsupported.map(row => row.reasonCode), ["KERNEL_PROTOCOL_UNSUPPORTED", "KERNEL_PROTOCOL_UNSUPPORTED"]);
    assert.deepEqual(result.nodes.map(({ node }) => node.port), [1082, 1083]);
  }
});

test("mixed proxy lines retain the selected default and separate all encrypted credentials", () => {
  const result = parseProxyImport([
    "198.51.100.10:6011:demo:with:colon",
    "[2001:db8::1]:6011::demo-pass-placeholder",
    "vless://" + uuid + "@proxy.example.com:443?security=reality&flow=xtls-rprx-vision&sni=example.com&pbk=" + fakeKey,
    "vmess://" + b64(JSON.stringify({ id: uuid, add: "proxy.example.com", port: 443, net: "ws", tls: "tls", path: "/proxy" })),
    "trojan://" + password + "@proxy.example.com:443",
    "ss://" + b64("aes-128-gcm:" + password) + "@proxy.example.com:8388#Modern",
    "ss://" + b64("2022-blake3-aes-128-gcm:" + password + ":demo-psk@proxy.example.com:8388"),
    "vless://" + uuid + "@proxy.example.com:443?security=reality&type=ws",
    "hysteria2://" + password + "@proxy.example.com:443",
    "ss://" + b64("aes-128-gcm:" + password) + "@proxy.example.com:8388/?plugin=demo",
    "http://demo:bad%09value@proxy.example.com:8080",
  ].join("\n"), { defaultFourPartProtocol: "socks5" });
  assert.deepEqual(result.nodes.map(n => n.node.protocol), ["socks5h", "socks5h", "vless", "vmess", "trojan", "ss", "ss"]);
  assert.deepEqual(result.nodes.slice(0, 2).map(n => [n.fourPart, n.node.host, n.auth?.password]),
    [[true, "198.51.100.10", "with:colon"], [true, "2001:db8::1", password]]);
  assert.equal(result.nodes[2].secret?.uuid, uuid);
  assert.equal(result.nodes[3].node.xray?.path, "/proxy");
  assert.equal(result.nodes[5].secret?.password, password);
  assert.equal(result.nodes[6].secret?.password, password + ":demo-psk");
  assert.deepEqual(result.skippedUnsupported.map(row => row.type), ["vless", "hysteria2", "ss", "http"]);
  assert.deepEqual(result.skippedUnsupported.map(row => row.reasonCode), [
    "INVALID_NODE_OPTIONS", "KERNEL_PROTOCOL_UNSUPPORTED", "SHADOWSOCKS_PLUGIN_UNSUPPORTED", "INVALID_ENDPOINT_OR_CREDENTIALS",
  ]);
  assert.match(result.skippedUnsupported[0].reason, /REALITY/);
  assert.doesNotMatch(JSON.stringify(result.nodes.map(n => n.node)) + JSON.stringify(result.skippedUnsupported), new RegExp(uuid + "|" + password));
});

test("standard proxy URI fragments supply a display name", () => {
  const percent = "http://proxy.example.com:8080#香港0.5%倍率";
  const result = parseProxyImport(["# proxies", "http://proxy.example.com:8080#%20上海%20", "socks5://proxy.example.com:1080/#备用", percent].join("\n"));
  assert.deepEqual(result.nodes.map(({ node }) => [node.protocol, node.name]),
    [["http", "上海"], ["socks5", "备用"], ["http", new URL(percent).hash.slice(1)]]);
  assert.deepEqual(result.skippedUnsupported, []);
});

test("four-part SOCKS5 imports use remote DNS and leave explicit proxy protocols intact", () => {
  const line = "proxy.example.com:1080:user:pass";
  for (const [options, expected] of [[undefined, "http"],
    [{ defaultFourPartProtocol: "http" }, "http"], [{ defaultFourPartProtocol: "socks5" }, "socks5h"]] as const) {
    const result = parseProxyImport(line, options);
    assert.equal(result.nodes[0]?.node.protocol, expected);
  }
  const options = { defaultFourPartProtocol: "socks5" } as const;
  for (const explicit of ["socks5://proxy.example.com:1080", "proxies: [{type: socks5, server: proxy.example.com, port: 1080}]"]) {
    assert.equal(parseProxyImport(explicit, options).nodes[0]?.node.protocol, "socks5");
  }
});

test("YAML accepts each encrypted protocol with whitelisted transport options", () => {
  const result = parseProxyImport([
    "proxies:",
    "  - {type: vless, server: proxy.example.com, port: 443, uuid: " + uuid + ", tls: true, servername: example.com, flow: xtls-rprx-vision, client-fingerprint: chrome, reality-opts: {public-key: " + fakeKey + ', short-id: "0123456789abcdef", spider-x: /}}',
    "  - {type: vmess, server: proxy.example.com, port: 443, uuid: " + uuid + ", network: ws, tls: true, ws-opts: {path: /proxy, headers: {Host: example.com}}}",
    "  - {type: trojan, server: proxy.example.com, port: 443, password: " + password + ", network: grpc, grpc-opts: {grpc-service-name: proxy}}",
    "  - {type: ss, server: proxy.example.com, port: 8388, cipher: aes-128-gcm, password: " + password + "}",
    "  - {type: vmess, server: proxy.example.com, port: 443, uuid: " + uuid + ", network: ws, ws-opts: {path: '//example.com'}}",
  ].join("\n"));
  assert.deepEqual(result.nodes.map(n => n.node.protocol), ["vless", "vmess", "trojan", "ss"]);
  assert.equal(result.nodes[0].node.xray?.security, "reality");
  assert.equal(result.nodes[0].node.xray?.realityPublicKey, fakeKey);
  assert.equal(result.nodes[1].node.xray?.hostHeader, "example.com");
  assert.equal(result.nodes[2].node.xray?.serviceName, "proxy");
  assert.match(result.skippedUnsupported[0].reason, /path/);
});

test("encrypted transport options cannot expose their own authentication secret", () => {
  const result = parseProxyImport([
    "vless://" + uuid + "@proxy.example.com:443?security=tls&type=ws&path=/route/" + uuid,
    "vmess://" + b64(JSON.stringify({ id: uuid, add: "proxy.example.com", port: 443, net: "ws", host: uuid + ".example.com" })),
    "trojan://" + password + "@proxy.example.com:443?type=grpc&serviceName=service-" + password,
    "vless://" + uuid + "@proxy.example.com:443?security=reality&sni=example.com&pbk=" + fakeKey + "&spx=/" + uuid,
    "trojan://demo@proxy.example.com:443?type=ws&path=/demo",
  ].join("\n"));
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].node.xray?.path, "/demo");
  assert.deepEqual(result.skippedUnsupported.map(item => item.reason),
    Array(4).fill("Encrypted node transport field must not embed its authentication secret."));
  assert.doesNotMatch(JSON.stringify(result.skippedUnsupported), new RegExp(uuid + "|" + password));
});

test("plaintext exceptions and ciphers follow the locked kernel matrix", () => {
  const result = parseProxyImport([
    "vless://" + uuid + "@198.51.100.10:443",
    "trojan://" + password + "@[2001:db8::1]:443?security=none",
    "ss://" + b64("none:" + password) + "@proxy.example.com:8388",
    "ss://" + b64("plain:" + password) + "@proxy.example.com:8388",
    "trojan://" + password + "@proxy.example.com:443?allowInsecure=1",
    "vless://" + uuid + "@[::ffff:127.0.0.1]:443",
    "vless://" + uuid + "@[fc0::1]:443",
    "trojan://" + password + "@proxy.local:443?security=none",
    "trojan://" + password + "@[febf::1]:443?security=none",
  ].join("\n"));
  assert.deepEqual(result.nodes.map(item => item.node.host), ["::ffff:7f00:1", "proxy.local", "febf::1"]);
  assert.deepEqual(result.skippedUnsupported.map(item => item.reason), [
    "Plaintext VLESS or Trojan requires TLS or REALITY for public hosts in Xray-core v26.",
    "Plaintext VLESS or Trojan requires TLS or REALITY for public hosts in Xray-core v26.",
    "Unsupported proxy cipher.", "Unsupported proxy cipher.",
    "TLS allowInsecure is not supported by Xray-core v26.",
    "Plaintext VLESS or Trojan requires TLS or REALITY for public hosts in Xray-core v26.",
  ]);
});

test("share link mode follows the selected transport", () => {
  const base = "trojan://" + password + "@proxy.example.com:443?type=";
  const vmess = { id: uuid, add: "proxy.example.com", port: 443, net: "grpc", path: "rpc", mode: "multi" };
  const result = parseProxyImport([base + "grpc&mode=gun&serviceName=rpc", base + "grpc&mode=multi",
    "vmess://" + b64(JSON.stringify(vmess)), base + "splithttp&mode=packet-up"].join("\n"));
  assert.deepEqual(result.nodes.map(({ node }) => node.xray), [
    { network: "grpc", serviceName: "rpc" }, { network: "xhttp", xhttpMode: "packet-up" },
  ]);
  assert.deepEqual(result.skippedUnsupported.map(row => row.reasonCode), ["INVALID_NODE_OPTIONS", "INVALID_NODE_OPTIONS"]);
});

test("share links omit empty transport fields and filter blank ALPN entries", () => {
  const vmess = { id: uuid, add: "proxy.example.com", port: 443, net: "xhttp", sni: "", alpn: "", fp: "", path: "", host: "", mode: "" };
  const trojan = "trojan://" + password + "@proxy.example.com:443";
  const result = parseProxyImport([
    "vmess://" + b64(JSON.stringify(vmess)),
    trojan + "?sni=&alpn=&fp=&host=&path=&serviceName=&mode=&sid=&spx=",
    trojan + "?alpn=h2,%20,http%2F1.1",
  ].join("\n"));
  assert.deepEqual(result.skippedUnsupported, []);
  assert.deepEqual(result.nodes.map(item => item.node.xray), [{ network: "xhttp" }, {}, { alpn: ["h2", "http/1.1"] }]);
});
