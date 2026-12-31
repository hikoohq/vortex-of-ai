#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { type RemoteGatewayConfigPatch, type RemotePairingResult } from "@hikoo-core/ai-law-contracts";
import { renderMobileTerminalQr } from "@hikoo-core/ai-tide-core";
import { ThroneClient } from "./client.js";

const usage = `Usage: hikoo [status|start|quit]
       hikoo remote <status|enable|disable|pair|pair-cancel|devices|revoke> [options]
       hikoo trust <id> <public-key-file>
       hikoo install <source> <signature-file>
       hikoo rollback <id> <version> [target]
       hikoo call <plugin-id> <method>  (JSON on stdin)`;
const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
let home: string | undefined;
const homeIndex = argv.findIndex(arg => arg === "--hikoo-home" || arg.startsWith("--hikoo-home="));
if (homeIndex !== -1) {
  const inline = argv[homeIndex].includes("=");
  if (inline) home = argv.splice(homeIndex, 1)[0].slice("--hikoo-home=".length);
  else [, home] = argv.splice(homeIndex, 2);
  if (!home || home.startsWith("--")) throw Error("--hikoo-home requires a path.");
}
const [command = "status", ...args] = argv;
const valid = (["status", "start", "quit"].includes(command) && args.length === 0)
  || (["trust", "install", "call"].includes(command) && args.length === 2)
  || (command === "rollback" && (args.length === 2 || args.length === 3));
if (command !== "remote" && (!valid || args.some(value => !value.trim() || value.startsWith("-")))) {
  console.error(usage);
  process.exit(1);
}

const [arg, ...rest] = args;

function remoteCommand(action: string | undefined, args: string[]) {
  if (action === "enable") {
    const { values } = parseArgs({ args, options: {
      alias: { type: "string" },
      listen: { type: "string" },
      port: { type: "string" },
      relay: { type: "string" },
      "private-url": { type: "string", multiple: true },
      "allow-secret-reveal": { type: "string" },
    } });
    const params: RemoteGatewayConfigPatch = { enabled: true };
    if (values.alias !== undefined) params.hostAlias = values.alias;
    if (values.listen !== undefined) {
      if (values.listen !== "0.0.0.0" && values.listen !== "127.0.0.1") throw Error("Invalid --listen address.");
      params.listenHost = values.listen;
    }
    if (values.port !== undefined) {
      const port = Number(values.port);
      if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw Error("--port requires a TCP port from 1 to 65535.");
      params.port = port;
    }
    if (values.relay !== undefined) params.relayUrl = values.relay;
    if (values["private-url"]) params.privateNet = values["private-url"];
    const allow = values["allow-secret-reveal"];
    if (allow !== undefined) {
      if (allow !== "true" && allow !== "false") throw Error("--allow-secret-reveal requires true or false.");
      params.allowSecretReveal = allow === "true";
    }
    return { method: "remote.config.update", params: { ...params } };
  }
  const { values, positionals } = parseArgs({
    args, allowPositionals: action === "revoke",
    options: action === "pair" ? { qr: { type: "boolean" }, mutual: { type: "boolean" } } : {},
  });
  switch (action) {
    case "status": return { method: "remote.config.get" };
    case "disable": return { method: "remote.config.update", params: { enabled: false } };
    case "pair": return { method: "remote.pairing.create", qr: values.qr === true, params: { allowMutual: values.mutual === true } };
    case "pair-cancel": return { method: "remote.pairing.cancel" };
    case "devices": return { method: "remote.devices.list" };
    case "revoke":
      if (positionals.length !== 1) throw Error("Usage: hikoo remote revoke <deviceId>");
      return { method: "remote.devices.revoke", params: { deviceId: positionals[0] } };
    default: throw Error("Expected remote status, enable, disable, pair, pair-cancel, devices, or revoke.");
  }
}

const remote = command === "remote" ? remoteCommand(arg, rest) : undefined;
const client = await ThroneClient.connect({
  role: "control",
  home,
  autoSpawn: remote ? arg === "enable" : !["status", "quit"].includes(command),
  existingOnly: Boolean(remote && arg !== "enable"),
});
try {
  let result: unknown;
  if (remote) {
    result = await client.call("vortex.core", remote.method, remote.params ?? {});
    if (remote.qr) console.error(renderMobileTerminalQr((result as RemotePairingResult).code));
  } else if (command === "status" || command === "start") result = await client.request("daemon.status");
  else if (command === "quit") result = await client.request("daemon.shutdown");
  else if (command === "install")
    result = await client.request("plugins.install", {
      source: arg,
      signature: JSON.parse(await readFile(rest[0], "utf8")),
    });
  else if (command === "trust")
    result = await client.request("plugins.trust", { id: arg, publicKey: await readFile(rest[0], "utf8") });
  else if (command === "rollback")
    result = await client.request("plugins.rollback", {
      id: arg,
      version: rest[0],
      target: rest[1] ?? "any",
    });
  else if (command === "call") {
    // Read parameters on stdin so credentials do not appear on the command line.
    process.stdin.setEncoding("utf8");
    let body = "";
    for await (const chunk of process.stdin) body += chunk;
    result = await client.call(arg, rest[0], body.trim() ? JSON.parse(body) : {});
  } else throw Error("Expected start, status, quit, trust, install, rollback, or call.");
  console.log(JSON.stringify(result));
} finally {
  client.close();
}
