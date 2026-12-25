import { randomBytes, type KeyObject } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  failedPrecondition, forbidden, invalidArgument, MOBILE_DEVICE_REVOKED_CLOSE, MOBILE_HOST_ID, MOBILE_SESSION_ID,
  REMOTE_MAX_FRAME_BYTES, mobileClientTranscript, mobileServerTranscript, unauthorized, unavailable,
  type BoundHostProfile, type ConnectionTier, type HostEndpointCandidates, type MobileClientHello,
  type MobileEncryptedFrame, type MobilePairingPayloadV1, type MobileServerHello,
} from "@hikoo-core/ai-law-contracts";
import {
  connectMobileWebSocket, generateMobileEphemeralKey, JsonRpcPeer, mobileBytes, mobileIdentityId,
  mobilePairingProof, mobilePublicKey, mobileSessionCipher, mobileSign, mobileVerify,
  type MobileFrameCipher, z,
} from "@hikoo-core/ai-tide-core";

export const remoteTierRank = { lan: 0, private: 1, relay: 2 } satisfies Record<ConnectionTier, number>;
const startsAfter = { lan: 0, private: 250, relay: 600 } satisfies Record<ConnectionTier, number>;

function endpoint(value: string, relay = false): URL {
  if (value.length > 512 || /[?#\\\p{Cc}]/u.test(value)) throw Error("Invalid remote endpoint.");
  const url = new URL(value);
  if (url.username || url.password) throw Error("Unexpected credentials in remote endpoint.");
  if (relay) {
    if (url.protocol === "http:") url.protocol = "ws:";
    if (url.protocol === "https:") url.protocol = "wss:";
    const base = url.pathname.replace(/\/+$/g, "").replace(/\/v1\/(?:host|client)$/, "");
    url.pathname = base + "/v1/client";
  }
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw Error("Invalid remote endpoint protocol.");
  return url;
}

const pairingSchema = z.object({
  v: z.literal(1), hid: z.string().regex(MOBILE_HOST_ID), alias: z.string().trim().min(1).max(32),
  hpub: z.string(), pid: z.string().regex(MOBILE_SESSION_ID), tok: z.string(), exp: z.number().int().safe(),
  lan: z.array(z.string()).max(16), vpn: z.array(z.string()).max(16), relay: z.string().optional(),
});
const serverHello = z.strictObject({
  t: z.literal("server_hello"), v: z.literal(1), ephPub: z.string().length(43),
  nonce: z.string().length(22), hostAlias: z.string().min(1).max(32), sig: z.string().length(86),
});

export function parseRemotePairingCode(input: string): MobilePairingPayloadV1 {
  try {
    let text = input.trim();
    if (text.startsWith("hikoo-pair://")) text = new URL(text).searchParams.get("code") ?? "";
    if (!text.startsWith("HIKOO1-") || text.length > 4096) throw Error("Invalid pairing prefix.");
    const data = pairingSchema.parse(JSON.parse(mobileBytes(text.slice(7)).toString("utf8")));
    mobileBytes(data.tok, 32);
    if (mobileIdentityId("host", data.hpub) !== data.hid || data.exp < Date.now()) throw Error("Invalid pairing identity or expiry.");
    for (const url of [...data.lan, ...data.vpn]) endpoint(url);
    if (data.relay) endpoint(data.relay, true);
    return data;
  } catch {
    throw failedPrecondition("Create a new pairing code on the runtime node.", { code: "MOBILE_PAIRING_INVALID" });
  }
}

interface Candidate {
  tier: ConnectionTier;
  url: URL;
}

export interface RemoteConnection {
  readonly tier: ConnectionTier;
  readonly peer: JsonRpcPeer;
}

function revoked() {
  return forbidden("This device is no longer paired.", { code: "MOBILE_DEVICE_REVOKED" });
}

async function dial(candidate: Candidate, profile: BoundHostProfile, identity: KeyObject, name: string,
  pairing: MobilePairingPayloadV1 | undefined, abort: AbortSignal): Promise<RemoteConnection> {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(7_000)]);
  const ws = await connectMobileWebSocket(candidate.url, REMOTE_MAX_FRAME_BYTES, signal);
  const relay = candidate.tier === "relay";
  const sessionId = relay ? randomBytes(16).toString("hex") : undefined;
  const deviceId = profile.deviceId;
  const ephemeral = generateMobileEphemeralKey();
  const hello: Omit<MobileClientHello, "sig"> = {
    t: "client_hello", v: 1, mode: pairing ? "pair" : "session", hostId: profile.hostId,
    deviceId, deviceName: name, devicePub: mobilePublicKey(identity), ephPub: mobilePublicKey(ephemeral),
    nonce: randomBytes(16).toString("base64url"), ts: Date.now(), pairingId: pairing?.pid,
  };
  if (pairing) hello.pairProof = mobilePairingProof(pairing.tok, hello).toString("base64url");
  const signedHello: MobileClientHello = { ...hello, sig: mobileSign(identity, mobileClientTranscript(hello)) };

  return new Promise((resolve, reject) => {
    let cipher: MobileFrameCipher | undefined;
    let closeError: Error | undefined;
    let closed = false;
    let sentHello = false;
    let ping: NodeJS.Timeout | undefined;
    let pongTimeout: NodeJS.Timeout | undefined;
    let awaitingPong: Buffer | undefined;
    const messages = new Set<(message: unknown) => void>();
    const closes = new Set<(error?: Error) => void>();
    const cleanup = () => signal.removeEventListener("abort", cancel);
    const finish = (error: Error) => {
      if (closed) return;
      closed = true;
      cleanup();
      clearInterval(ping);
      clearTimeout(pongTimeout);
      if (!cipher) reject(error);
      cipher?.destroy();
      for (const listener of closes) listener(error);
      closes.clear();
      messages.clear();
    };
    function cancel() {
      finish(unavailable("Remote connection probe cancelled or timed out."));
      ws.close(1001);
    }
    function sendInner(frame: unknown) {
      const text = JSON.stringify(frame);
      if (!ws.send(relay ? JSON.stringify({ type: "relay_envelope", sessionId, deviceId, frame: text }) : text)) {
        ws.close(1011);
        throw unavailable("Remote connection closed while sending.");
      }
    }
    function sendHello() {
      if (sentHello) return;
      sentHello = true;
      sendInner(signedHello);
    }
    const peer = new JsonRpcPeer({
      get isClosed() { return closed || ws.closed; },
      send(message) {
        if (!cipher || closed) throw unavailable("Remote connection is closed.");
        const text = JSON.stringify(message);
        if (cipher.sealedLength(text) > REMOTE_MAX_FRAME_BYTES - (relay ? 256 : 0)) {
          throw invalidArgument("The remote request exceeds the transport limit.", { code: "PAYLOAD_TOO_LARGE" });
        }
        sendInner(cipher.seal(text));
      },
      onMessage(listener) { messages.add(listener); return () => { messages.delete(listener); }; },
      onClose(listener) { closes.add(listener); return () => { closes.delete(listener); }; },
      close() { finish(unavailable("Remote connection closed.")); ws.close(); },
    }, { defaultTimeoutMs: 120_000 });
    ws.onPong(bytes => { if (awaitingPong?.equals(bytes)) clearTimeout(pongTimeout); });
    ws.onClose(code => finish(code === MOBILE_DEVICE_REVOKED_CLOSE ? revoked() :
      closeError ?? unavailable("Remote connection closed.", { closeCode: code })));
    ws.onMessage(raw => {
      try {
        let parsed = JSON.parse(raw);
        if (relay) {
          if (parsed.type === "host_status" && parsed.hostId === profile.hostId) {
            if (parsed.online === true) sendHello();
            else if (sentHello) ws.close(1001);
            return;
          }
          if (parsed.type !== "relay_envelope" || parsed.sessionId !== sessionId || parsed.deviceId !== deviceId) return;
          parsed = JSON.parse(parsed.frame);
        }
        if (!cipher) {
          if (parsed.t === "handshake_error") {
            const message = "The runtime node rejected the remote handshake.";
            if (parsed.code === "MOBILE_DEVICE_REVOKED") closeError = revoked();
            else if (parsed.code === "MOBILE_PAIRING_INVALID") {
              closeError = failedPrecondition(message, { code: "MOBILE_PAIRING_INVALID" });
            } else {
              closeError = invalidArgument(message, { code: "MOBILE_INVALID_FRAME" });
            }
            // A handshake error has no authenticated server signature. The close frame is still consumed normally.
            ws.close(parsed.code === "MOBILE_DEVICE_REVOKED" ? MOBILE_DEVICE_REVOKED_CLOSE : 1008);
            return;
          }
          const reply: MobileServerHello = serverHello.parse(parsed);
          if (!mobileVerify(profile.hostSigningPublicKey, mobileServerTranscript(signedHello, reply), reply.sig)) {
            closeError = unauthorized("Remote host identity does not match the pairing code.", { code: "MOBILE_HOST_IDENTITY_MISMATCH" });
            ws.close(1008);
            return;
          }
          cipher = mobileSessionCipher("device", ephemeral, signedHello, reply);
          cleanup();
          ping = setInterval(() => {
            awaitingPong = randomBytes(8);
            ws.ping(awaitingPong);
            pongTimeout = setTimeout(() => ws.close(1001), 10_000);
            pongTimeout.unref();
          }, 25_000);
          ping.unref();
          resolve({ tier: candidate.tier, peer });
          return;
        }
        const message: unknown = JSON.parse(cipher.open(parsed as MobileEncryptedFrame));
        for (const listener of messages) listener(message);
      } catch {
        ws.close(1008);
      }
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) { cancel(); return; }
    try {
      if (relay) {
        if (!ws.send(JSON.stringify({ type: "client_attach", hostId: profile.hostId, deviceId, sessionId })))
          throw unavailable("Unable to attach to the remote relay.");
      } else sendHello();
    } catch (error) {
      finish(error as Error);
      ws.close(1011);
    }
  });
}

export async function probeRemoteHost(profile: BoundHostProfile, identity: KeyObject, name: string,
  options: { pairing?: MobilePairingPayloadV1; signal?: AbortSignal; betterThan?: ConnectionTier } = {}): Promise<RemoteConnection> {
  const endpoints: HostEndpointCandidates = profile.endpoints;
  const candidates: Candidate[] = [];
  for (const [tier, urls] of [
    ["lan", endpoints.lan], ["private", endpoints.privateNet], ["relay", endpoints.relayUrl ? [endpoints.relayUrl] : []],
  ] as const) {
    if (options.betterThan && remoteTierRank[tier] >= remoteTierRank[options.betterThan]) continue;
    for (const value of new Set(urls)) {
      try { candidates.push({ tier, url: endpoint(value, tier === "relay") }); } catch { /* Try the other configured routes. */ }
    }
  }
  if (!candidates.length) throw unavailable("No eligible remote endpoint.");
  const stop = new AbortController();
  const signal = AbortSignal.any(options.signal ? [stop.signal, options.signal] : [stop.signal]);
  let winner: RemoteConnection | undefined;
  try {
    return await Promise.any(candidates.map(async candidate => {
      if (startsAfter[candidate.tier]) await delay(startsAfter[candidate.tier], undefined, { signal });
      const connection = await dial(candidate, profile, identity, name, options.pairing, signal);
      if (winner || signal.aborted) {
        connection.peer.close();
        throw unavailable("Remote route no longer needed.");
      }
      return winner = connection;
    }));
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof AggregateError) {
      for (const code of ["MOBILE_DEVICE_REVOKED", "MOBILE_HOST_IDENTITY_MISMATCH", "MOBILE_PAIRING_INVALID"]) {
        const cause = error.errors.find(item => item?.details?.code === code);
        if (cause) throw cause;
      }
      throw unavailable("The remote runtime node is unreachable.");
    }
    throw error;
  } finally {
    stop.abort();
  }
}
