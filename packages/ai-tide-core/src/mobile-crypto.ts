import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, sign, timingSafeEqual, verify, type KeyObject,
} from "node:crypto";
import {
  mobileClientTranscript, mobileServerTranscript, type MobileClientHello, type MobileEncryptedFrame, type MobileServerHello,
  type MutualPairingAccept, type MutualPairingOffer,
} from "@hikoo-core/ai-law-contracts";

const spki = {
  ed25519: Buffer.from("302a300506032b6570032100", "hex"),
  x25519: Buffer.from("302a300506032b656e032100", "hex"),
} as const;

export function mobileBytes(text: unknown, length?: number): Buffer {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]+$/.test(text) ||
      (length !== undefined && text.length !== Math.ceil(length * 4 / 3))) {
    throw new Error("Invalid base64url field.");
  }
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text || (length !== undefined && bytes.length !== length)) {
    throw new Error("Invalid base64url field.");
  }
  return bytes;
}

export function importMobilePublicKey(kind: keyof typeof spki, publicKey: string): KeyObject {
  return createPublicKey({ key: Buffer.concat([spki[kind], mobileBytes(publicKey, 32)]), type: "spki", format: "der" });
}

export function mobilePublicKey(key: KeyObject): string {
  const publicKey = key.type === "private" ? createPublicKey(key) : key;
  return publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
}

export function generateMobileSigningKey() {
  return generateKeyPairSync("ed25519").privateKey;
}

export function generateMobileEphemeralKey() {
  return generateKeyPairSync("x25519").privateKey;
}

export function mobileIdentityId(kind: "host" | "dev", publicKey: string): string {
  return "hk_" + kind + "_" + createHash("sha256").update(mobileBytes(publicKey, 32)).digest("hex").slice(0, 32);
}

export function mobileSign(key: KeyObject, transcript: string): string {
  return sign(null, Buffer.from(transcript), key).toString("base64url");
}

export function mobileVerify(publicKey: string, transcript: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(transcript), importMobilePublicKey("ed25519", publicKey), mobileBytes(signature, 64));
  } catch {
    return false;
  }
}

export function decodeMobilePairingCode(input: string): unknown {
  let text = input.trim();
  if (text.startsWith("hikoo-pair://")) text = new URL(text).searchParams.get("code") ?? "";
  if (!text.startsWith("HIKOO1-") || text.length > 4096) throw new Error("Invalid pairing prefix.");
  return JSON.parse(mobileBytes(text.slice(7)).toString("utf8"));
}

export function mobileMutualOfferTranscript(peerHostId: string, peerDeviceId: string,
  { hostId, hostPub, hostAlias, nonce, ts }: Omit<MutualPairingOffer, "hostSig">): string {
  return ["hikoo-mutual-v1:offer", peerHostId, peerDeviceId, hostId, hostPub, hostAlias, nonce, ts].join("\n");
}

export function mobileMutualAcceptTranscript(hostId: string, peerDeviceId: string, peerHostId: string, nonce: string,
  { deviceId, devicePub, deviceName, ts }: Omit<MutualPairingAccept, "hostSig" | "deviceSig">): string {
  return ["hikoo-mutual-v1:accept", hostId, peerDeviceId, peerHostId, nonce, deviceId, devicePub, deviceName, ts].join("\n");
}

export function mobilePairingProof(token: string, hello: Omit<MobileClientHello, "sig">): Buffer {
  return createHmac("sha256", mobileBytes(token, 32)).update(mobileClientTranscript(hello)).digest();
}

export function mobilePairingProofMatches(token: string, hello: MobileClientHello): boolean {
  try {
    return timingSafeEqual(mobilePairingProof(token, hello), mobileBytes(hello.pairProof, 32));
  } catch {
    return false;
  }
}

export function signMobileServerHello(key: KeyObject, client: MobileClientHello, server: Omit<MobileServerHello, "sig">): MobileServerHello {
  return { ...server, sig: mobileSign(key, mobileServerTranscript(client, server)) };
}

export function mobileRelayRegisterTranscript(hostId: string, nonce: string, ts: number): string {
  return ["hikoo-relay-v1:host_register", hostId, nonce, ts].join("|");
}

export function mobileRelayRevokeTranscript(hostId: string, deviceId: string, ts: number): string {
  return ["hikoo-relay-v1:host_revoke_device", hostId, deviceId, ts].join("|");
}

type Direction = "C2H" | "H2C";

function frameContext(hostId: string, deviceId: string, direction: Direction, seq: number) {
  const iv = Buffer.alloc(12);
  iv.write(direction, "ascii");
  iv.writeBigUInt64BE(BigInt(seq), 4);
  return { iv, aad: Buffer.from(["hikoo-mobile-v1:frame", hostId, deviceId, direction, seq].join("|")) };
}

export class MobileFrameCipher {
  private readSeq = 1;
  private writeSeq = 1;
  private destroyed = false;
  private readonly readDir: Direction;
  private readonly writeDir: Direction;
  private readonly readKey: Buffer;
  private readonly writeKey: Buffer;

  constructor(private readonly hostId: string, private readonly deviceId: string, material: Buffer, role: "host" | "device") {
    this.readDir = role === "host" ? "C2H" : "H2C";
    this.writeDir = role === "host" ? "H2C" : "C2H";
    this.readKey = this.readDir === "C2H" ? material.subarray(0, 32) : material.subarray(32);
    this.writeKey = this.writeDir === "C2H" ? material.subarray(0, 32) : material.subarray(32);
  }

  sealedLength(plaintext: string): number {
    return Math.ceil((Buffer.byteLength(plaintext) + 16) * 4 / 3) +
      Buffer.byteLength(JSON.stringify({ t: "enc", seq: this.writeSeq, ct: "" }));
  }

  seal(plaintext: string): MobileEncryptedFrame {
    const seq = this.writeSeq;
    if (this.destroyed || !Number.isSafeInteger(seq)) throw new Error("Session closed.");
    const { iv, aad } = frameContext(this.hostId, this.deviceId, this.writeDir, seq);
    const cipher = createCipheriv("aes-256-gcm", this.writeKey, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64url");
    this.writeSeq++;
    return { t: "enc", seq, ct };
  }

  open(frame: MobileEncryptedFrame): string {
    if (this.destroyed || frame?.t !== "enc" || !Number.isSafeInteger(frame.seq) || frame.seq !== this.readSeq) {
      throw new Error("Unexpected encrypted frame sequence.");
    }
    const bytes = mobileBytes(frame.ct);
    if (bytes.length < 16) throw new Error("Invalid encrypted frame.");
    const { iv, aad } = frameContext(this.hostId, this.deviceId, this.readDir, frame.seq);
    const decipher = createDecipheriv("aes-256-gcm", this.readKey, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(bytes.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString("utf8");
    this.readSeq++;
    return plaintext;
  }

  destroy() {
    this.destroyed = true;
    this.readKey.fill(0);
    this.writeKey.fill(0);
  }
}

export function mobileSessionCipher(
  role: "host" | "device", ephemeralKey: KeyObject, client: MobileClientHello, server: Omit<MobileServerHello, "sig">,
): MobileFrameCipher {
  const peer = importMobilePublicKey("x25519", role === "host" ? client.ephPub : server.ephPub);
  const shared = diffieHellman({ privateKey: ephemeralKey, publicKey: peer });
  try {
    if (shared.every(byte => byte === 0)) throw new Error("Invalid session key.");
    const salt = Buffer.concat([mobileBytes(client.nonce, 16), mobileBytes(server.nonce, 16)]);
    const info = ["hikoo-mobile-v1:keys", client.hostId, client.deviceId, client.ephPub, server.ephPub].join("|");
    const material = Buffer.from(hkdfSync("sha256", shared, salt, info, 64));
    return new MobileFrameCipher(client.hostId, client.deviceId, material, role);
  } finally {
    shared.fill(0);
  }
}
