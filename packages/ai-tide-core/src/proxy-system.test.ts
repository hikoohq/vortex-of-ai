import * as assert from "node:assert/strict";
import { test } from "node:test";
import { systemProxyFor } from "./proxy-system.js";

test("Windows proxy registry supports per-protocol entries and semicolon bypasses", async t => {
  const run = t.mock.fn(async (command: string, args: string[]) => {
    assert.equal(command, "reg.exe");
    assert.deepEqual(args, ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]);
    return { stdout: [
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ    http=web-proxy:8080;https=secure-proxy:8081;socks=socks-proxy:1080",
      "    ProxyOverride    REG_SZ    *.trusted.test;<local>;127.0.0.1",
    ].join("\r\n") };
  });
  const options = { env: {}, platform: "win32" as const, run };
  const proxy = async (url: string) => (await systemProxyFor(new URL(url), options))?.url;
  assert.equal(await proxy("https://update.example.test"), "http://secure-proxy:8081/");
  assert.equal(await proxy("http://update.example.test"), "http://web-proxy:8080/");
  for (const host of ["api.trusted.test", "intranet", "127.0.0.1"]) assert.equal(await proxy("https://" + host), undefined);
  assert.equal(run.mock.callCount(), 1);
});

test("Linux GNOME manual mode selects SOCKS when HTTP proxies are unset and honors ignore-hosts", async t => {
  const run = t.mock.fn(async (command: string, args: string[]) => {
    assert.equal(command, "gsettings");
    const outputs: Record<string, string> = {
      "org.gnome.system.proxy mode": "'manual'",
      "org.gnome.system.proxy ignore-hosts": "['localhost', '*.trusted.test', '10.0.0.0/8']",
      "org.gnome.system.proxy.https host": "''",
      "org.gnome.system.proxy.http host": "''",
      "org.gnome.system.proxy.socks host": "'::1'",
      "org.gnome.system.proxy.socks port": "1080",
    };
    return { stdout: outputs[args.slice(1).join(" ")] ?? "0" };
  });
  const options = { platform: "linux" as const, env: {}, run };
  const proxy = async (url: string) => (await systemProxyFor(new URL(url), options))?.url;
  assert.equal(await proxy("https://update.example.test"), "socks5h://[::1]:1080");
  assert.equal(await proxy("https://api.trusted.test"), undefined);
  assert.equal(await proxy("http://10.20.30.40"), undefined);
});

test("Windows ProxyOverride IPv4 wildcards only match addresses in the given network", async () => {
  const run = async () => ({ stdout: "ProxyEnable REG_DWORD 0x1\r\nProxyServer REG_SZ proxy.test:8080\r\nProxyOverride REG_SZ 192.168.*" });
  const proxy = async (host: string) => (await systemProxyFor(new URL("https://" + host), { env: {}, platform: "win32", run }))?.url;
  assert.equal(await proxy("192.168.1.8"), undefined);
  assert.equal(await proxy("192.169.1.8"), "http://proxy.test:8080/");
  assert.equal(await proxy("192.168.example.test"), "http://proxy.test:8080/");
});
