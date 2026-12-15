#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { ThroneClient } from "./client.js";
const [command = "status", arg, ...rest] = process.argv.slice(2);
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
      allowAdapter: rest.includes("--allow-adapter"),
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
    let body = "";
    for await (const chunk of process.stdin) body += chunk;
    result = await client.call(arg, rest[0], body.trim() ? JSON.parse(body) : {});
  } else throw Error("Expected start, status, quit, trust, install, rollback, or call.");
  console.log(JSON.stringify(result));
} finally {
  client.close();
}
