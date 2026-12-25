import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { HostEndpointCandidates } from "@hikoo-core/ai-law-contracts";
import { MOBILE_DIRECT_PATH } from "@hikoo-core/ai-law-contracts";

const multicast = "224.0.0.251";
const mdnsPort = 5353;
const service = "_hikoo-mobile._tcp.local";

export function isMobileLanAddress(address: string): boolean {
  return /^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/.test(address.replace(/^::ffff:/, ""));
}

function interfaces() {
  return Object.values(networkInterfaces()).flatMap(items => items ?? []).filter(entry => !entry.internal);
}

function lanAddresses() {
  return [...new Set(interfaces().filter(entry => entry.family === "IPv4" && isMobileLanAddress(entry.address))
    .map(entry => entry.address))];
}

export function mobileEndpoints(port: number | undefined, listenHost: string, ipv6: boolean, privateNet: string[], relayUrl?: string): HostEndpointCandidates {
  const url = (address: string) => "ws://" + address + ":" + port + MOBILE_DIRECT_PATH;
  const lan = port && listenHost !== "127.0.0.1" ? lanAddresses().map(url) : [];
  const tailscale = port && listenHost !== "127.0.0.1" ? interfaces().flatMap(({ address, family }) => {
    if (family === "IPv4" && /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(address)) return [url(address)];
    if (family === "IPv6" && ipv6 && address.toLowerCase().startsWith("fd7a:115c:a1e0:")) return [url("[" + address + "]")];
    return [];
  }) : [];
  return { lan, privateNet: [...new Set([...tailscale, ...privateNet])], ...(relayUrl && { relayUrl }) };
}

const dnsName = (name: string) =>
  Buffer.concat([...name.split(".").flatMap(label => [Buffer.from([Buffer.byteLength(label)]), Buffer.from(label)]), Buffer.of(0)]);

function record(name: string, type: number, ttl: number, data: Buffer) {
  const fields = Buffer.alloc(10);
  fields.writeUInt16BE(type, 0);
  fields.writeUInt16BE(type === 12 ? 1 : 0x8001, 2);
  fields.writeUInt32BE(ttl, 4);
  fields.writeUInt16BE(data.length, 8);
  return Buffer.concat([dnsName(name), fields, data]);
}

function announcement(hostId: string, port: number, address: string, ttl: number) {
  const target = hostId + ".local";
  const instance = hostId + "." + service;
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(port, 4);
  const txt = ["v=1", "hid=" + hostId, "port=" + port].map(value => Buffer.concat([Buffer.of(value.length), Buffer.from(value)]));
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(4, 6);
  return Buffer.concat([
    header,
    record(service, 12, ttl, dnsName(instance)),
    record(instance, 33, ttl, Buffer.concat([srv, dnsName(target)])),
    record(instance, 16, ttl, Buffer.concat(txt)),
    record(target, 1, ttl, Buffer.from(address.split(".").map(Number))),
  ]);
}

function matchesQuestion(packet: Buffer, names: Set<string>): boolean {
  if (packet.length < 12 || (packet[2] & 0x80) !== 0) return false;
  let offset = 12;
  const count = Math.min(32, packet.readUInt16BE(4));
  for (let item = 0; item < count && offset < packet.length; item++) {
    const labels: string[] = [];
    let cursor = offset;
    const initialOffset = offset;
    let next: number | undefined;
    for (let steps = 0; steps < 128 && cursor < packet.length; steps++) {
      const len = packet[cursor++];
      if (len === 0) {
        offset = (next ?? cursor) + 4;
        if (offset > packet.length) return false;
        if (names.has(labels.join(".").toLowerCase())) return true;
        break;
      }
      if ((len & 0xc0) === 0xc0 && cursor < packet.length) {
        const pointer = ((len & 0x3f) << 8) | packet[cursor++];
        if (pointer >= cursor - 2) return false;
        next ??= cursor;
        cursor = pointer;
      } else {
        if (len > 63 || cursor + len > packet.length) return false;
        labels.push(packet.toString("ascii", cursor, cursor + len));
        cursor += len;
      }
      if (steps === 127) return false;
    }
    if (offset === initialOffset) return false;
  }
  return false;
}

export function advertiseMobileGateway(hostId: string, port: number) {
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  const joined = new Set<string>();
  const names = new Set([service, hostId + "." + service, hostId + ".local"]);
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  function send(ttl: number) {
    if (closed) return;
    const current = new Set(lanAddresses());
    for (const address of joined) {
      if (current.has(address)) continue;
      try { socket.dropMembership(multicast, address); } catch { /* interface went away */ }
      joined.delete(address);
    }
    for (const address of current) {
      try {
        if (!joined.has(address)) {
          socket.addMembership(multicast, address);
          joined.add(address);
        }
        socket.setMulticastInterface(address);
        socket.send(announcement(hostId, port, address, ttl), mdnsPort, multicast, () => {});
      } catch { joined.delete(address); }
    }
  }
  const close = () => {
    if (closed) return;
    clearInterval(timer);
    closed = true;
    joined.clear();
    try { socket.close(); } catch { /* socket never bound */ }
  };
  socket.on("error", close);
  socket.on("message", packet => { if (matchesQuestion(packet, names)) send(120); });
  socket.bind(mdnsPort, () => {
    if (closed) return;
    socket.setMulticastTTL(255);
    send(120);
    timer = setInterval(() => send(120), 60_000);
    timer.unref();
  });
  socket.unref();
  return {
    get active() { return joined.size !== 0; },
    stop() { if (joined.size) send(0); close(); },
  };
}
