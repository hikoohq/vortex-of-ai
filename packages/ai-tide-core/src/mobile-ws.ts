import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import { TextDecoder } from "node:util";

const magic = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const acceptKey = (key: string) => createHash("sha1").update(key + magic).digest("base64");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function upgradeHeaders(headers: IncomingMessage["headers"]): boolean {
  return headers.upgrade?.toLowerCase() === "websocket" &&
    headers.connection?.toLowerCase().split(",").some(value => value.trim() === "upgrade") === true;
}

function validCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
    (code >= 3000 && code <= 4999);
}

/** RFC 6455 text transport used by the mobile Gateway and the standalone Relay. */
export class MobileWebSocket {
  private input: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private fragmentCount = 0;
  private closing = false;
  private ended = false;
  private receivedCode = 1006;
  private closeTimer?: NodeJS.Timeout;
  private readonly messages = new Set<(text: string) => void>();
  private readonly pongListeners = new Set<(payload: Buffer) => void>();
  private readonly closeListeners = new Set<(code: number) => void>();

  constructor(
    private readonly socket: Duplex, head: Buffer, private readonly client: boolean, private readonly maxBytes: number,
    private readonly maxReceiveBytes = maxBytes,
  ) {
    socket.pause();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(this.closeTimer);
      this.ended = true;
      for (const listener of this.closeListeners) listener(this.receivedCode);
      this.closeListeners.clear();
      this.messages.clear();
      this.pongListeners.clear();
      this.fragments = [];
      this.input = Buffer.alloc(0);
    });
    setImmediate(() => {
      if (socket.destroyed) return;
      if (head.length) this.consume(head);
      socket.on("data", (data: Buffer) => this.consume(data));
      socket.resume();
    });
  }

  get closed() { return this.closing || this.ended || this.socket.destroyed; }

  onMessage(listener: (text: string) => void) { this.messages.add(listener); }
  onPong(listener: (payload: Buffer) => void) { this.pongListeners.add(listener); }
  onClose(listener: (code: number) => void) {
    if (this.ended) listener(this.receivedCode);
    else this.closeListeners.add(listener);
  }

  send(text: string): boolean {
    if (this.closed) return false;
    const bytes = Buffer.from(text);
    if (bytes.length > this.maxBytes) return false;
    if (this.socket.writableLength > this.maxBytes * 2) {
      this.close(1009);
      return false;
    }
    this.write(1, bytes);
    return true;
  }

  ping(payload: Buffer) {
    if (!this.closed && payload.length <= 125) this.write(9, payload);
  }

  close(code = 1000) {
    if (this.closed) return;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(validCloseCode(code) ? code : 1002);
    this.closing = true;
    this.receivedCode = code;
    this.write(8, payload);
    this.finish();
  }

  private finish() {
    this.socket.end();
    this.closeTimer = setTimeout(() => this.socket.destroy(), 1_000);
    this.closeTimer.unref();
  }

  private write(opcode: number, payload: Buffer) {
    const length = payload.length;
    const extra = length < 126 ? 0 : length <= 0xffff ? 2 : 8;
    const header = Buffer.alloc(2 + extra);
    header[0] = 0x80 | opcode;
    header[1] = (this.client ? 0x80 : 0) | (extra === 0 ? length : extra === 2 ? 126 : 127);
    if (extra === 2) header.writeUInt16BE(length, 2);
    if (extra === 8) header.writeBigUInt64BE(BigInt(length), 2);
    if (!this.client) {
      this.socket.write(Buffer.concat([header, payload]));
      return;
    }
    const mask = randomBytes(4);
    const masked = Buffer.allocUnsafe(length);
    for (let index = 0; index < length; index++) masked[index] = payload[index] ^ mask[index % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private consume(bytes: Buffer) {
    if (this.closed) return;
    this.input = this.input.length === 0 ? bytes : Buffer.concat([this.input, bytes]);
    while (!this.closed && this.input.length >= 2) {
      const [first, second] = this.input;
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      const control = opcode >= 8;
      const lengthCode = second & 0x7f;
      if ((first & 0x70) !== 0 || masked === this.client || ![0, 1, 2, 8, 9, 10].includes(opcode) ||
          (control && (!fin || lengthCode > 125))) {
        return this.close(1002);
      }
      let offset = lengthCode < 126 ? 2 : lengthCode === 126 ? 4 : 10;
      if (this.input.length < offset) return;
      const wide = lengthCode === 127 ? this.input.readBigUInt64BE(2) : undefined;
      if (wide !== undefined && wide > BigInt(this.maxReceiveBytes)) return this.close(1009);
      const length = lengthCode < 126 ? lengthCode : wide === undefined ? this.input.readUInt16BE(2) : Number(wide);
      if ((lengthCode === 126 && length < 126) || (lengthCode === 127 && length <= 0xffff)) return this.close(1002);
      if (!control && this.fragmentBytes + length > this.maxReceiveBytes) return this.close(1009);
      const mask = masked ? this.input.subarray(offset, offset + 4) : undefined;
      if (masked) offset += 4;
      if (this.input.length < offset + length) return;
      const payload = this.input.subarray(offset, offset + length);
      this.input = this.input.subarray(offset + length);
      if (mask) for (let index = 0; index < length; index++) payload[index] ^= mask[index % 4];
      this.receive(fin, opcode, payload);
    }
  }

  private receive(fin: boolean, opcode: number, payload: Buffer) {
    if (opcode === 8) {
      if (payload.length === 1) return this.close(1002);
      const code = payload.length ? payload.readUInt16BE() : 1005;
      if (payload.length && !validCloseCode(code)) return this.close(1002);
      try { decoder.decode(payload.subarray(2)); }
      catch { return this.close(1007); }
      this.closing = true;
      this.receivedCode = code;
      this.write(8, payload);
      this.finish();
      return;
    }
    if (opcode === 9) { this.write(10, payload); return; }
    if (opcode === 10) {
      for (const listener of this.pongListeners) listener(payload);
      return;
    }
    if (opcode === 2) return this.close(1003);
    if ((opcode === 0) !== (this.fragmentCount > 0)) return this.close(1002);
    if (!fin || this.fragmentCount > 0) {
      if (++this.fragmentCount > 4096) return this.close(1009);
      if (payload.length) this.fragments.push(payload);
      this.fragmentBytes += payload.length;
      if (!fin) return;
      payload = Buffer.concat(this.fragments, this.fragmentBytes);
      this.fragments = [];
      this.fragmentCount = this.fragmentBytes = 0;
    }
    let text: string;
    try { text = decoder.decode(payload); }
    catch { return this.close(1007); }
    for (const listener of this.messages) listener(text);
  }
}

export function acceptMobileWebSocket(request: IncomingMessage, socket: Duplex, head: Buffer, maxBytes: number, maxReceiveBytes = maxBytes) {
  const key = request.headers["sec-websocket-key"];
  if (request.method !== "GET" || !upgradeHeaders(request.headers) || request.headers["sec-websocket-version"] !== "13" ||
      typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, "base64").toString("base64") !== key) {
    socket.once("error", () => socket.destroy());
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    return;
  }
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " +
    acceptKey(key) + "\r\n\r\n");
  return new MobileWebSocket(socket, head, false, maxBytes, maxReceiveBytes);
}

export function connectMobileWebSocket(url: URL, maxBytes: number, signal?: AbortSignal): Promise<MobileWebSocket> {
  const target = new URL(url);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") return Promise.reject(new Error("Expected a WebSocket URL."));
  target.protocol = url.protocol === "wss:" ? "https:" : "http:";
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const key = randomBytes(16).toString("base64");
    const req = request(target, { agent: false, timeout: 5_000, headers: {
      Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13",
    } });
    const abort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error("WebSocket probe cancelled."));
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    req.once("timeout", () => req.destroy(new Error("WebSocket upgrade timed out.")));
    req.once("error", error => { cleanup(); reject(error); });
    req.once("response", response => {
      cleanup();
      response.destroy();
      reject(new Error("WebSocket upgrade was rejected."));
    });
    req.once("upgrade", (response, socket, head) => {
      cleanup();
      if (response.statusCode !== 101 || !upgradeHeaders(response.headers) ||
          response.headers["sec-websocket-accept"] !== acceptKey(key) || response.headers["sec-websocket-extensions"] ||
          response.headers["sec-websocket-protocol"]) {
        socket.destroy();
        reject(new Error("Invalid WebSocket upgrade response."));
      } else {
        socket.setTimeout(0);
        resolve(new MobileWebSocket(socket, head, true, maxBytes));
      }
    });
    req.end();
  });
}
