import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

function cli(args: string[], input = "") {
  // Intercept the connection before importing the real CLI. Feed split bytes deterministically.
  const script = `
    import { readFileSync } from "node:fs";
    import { Readable } from "node:stream";
    import { ThroneClient } from ${JSON.stringify(new URL("../client.js", import.meta.url))};
    ThroneClient.connect = async () => {
      console.error("connect");
      const rpc = (...args) => { console.error("rpc"); return args; };
      return { request: rpc, call: rpc, close() {} };
    };
    if (process.argv[2] === "call") {
      const bytes = readFileSync(0);
      const chunks = [bytes.subarray(0, 65536), bytes.subarray(65536, 65540), bytes.subarray(65540)];
      Object.defineProperty(process, "stdin", { value: Readable.from(chunks, { objectMode: false, highWaterMark: 1 }) });
    }
    await import(${JSON.stringify(new URL("../cli.js", import.meta.url))});
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, "--", "hikoo", ...args],
    { input, encoding: "utf8", timeout: 10_000 });
  if (result.error) throw result.error;
  return result;
}

test("only an exact quit command can connect and request shutdown", () => {
  const help = cli(["quit", "--help"]);
  assert.deepEqual([help.status, help.stderr], [0, ""]);
  assert.match(help.stdout, /usage:.*hikoo/i);
  const extra = cli(["quit", "extra"]);
  assert.equal(extra.status, 1);
  assert.doesNotMatch(extra.stderr, /connect/);
  const quit = cli(["quit"]);
  assert.deepEqual([quit.status, quit.stderr.trim(), JSON.parse(quit.stdout)], [0, "connect\nrpc", ["daemon.shutdown"]]);
});

test("CLI call preserves Chinese and emoji split across stdin chunks", () => {
  const prompt = "x".repeat(65_535 - Buffer.byteLength('{"prompt":"')) + "中🦊\uFFFD";
  const result = cli(["call", "core", "identities.save"], JSON.stringify({ prompt }));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["core", "identities.save", { prompt }]);
});
