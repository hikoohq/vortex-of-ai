#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { ThroneClient } from "./client.js";

const usage = `Usage: hikoo [status|start|quit]
       hikoo trust <id> <public-key-file>
       hikoo install <source> <signature-file> [--allow-adapter]
       hikoo rollback <id> <version> [target]
       hikoo call <plugin-id> <method>  (JSON on stdin)`;
const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(usage);
  process.exit(0);
}
const [command = "status", ...args] = argv;
const allowAdapter = command === "install" && args.at(-1) === "--allow-adapter";
if (allowAdapter) args.pop();
const valid = (["status", "start", "quit"].includes(command) && args.length === 0)
  || (["trust", "install", "call"].includes(command) && args.length === 2)
  || (command === "rollback" && (args.length === 2 || args.length === 3));
if (!valid || args.some(value => !value.trim() || value.startsWith("-"))) {
  console.error(usage);
  process.exit(1);
}

const [arg, ...rest] = args;
const client = await ThroneClient.connect({
  role: "control",
  autoSpawn: !["status", "quit"].includes(command),
});
try {
  let result: unknown;
  if (command === "status" || command === "start") result = await client.request("daemon.status");
  else if (command === "quit") result = await client.request("daemon.shutdown");
  else if (command === "install")
    result = await client.request("plugins.install", {
      source: arg,
      signature: JSON.parse(await readFile(rest[0], "utf8")),
      allowAdapter,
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
