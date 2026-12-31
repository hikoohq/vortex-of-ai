import { DETAIL_CODES, notSupported } from "./errors.js";

export type LocalMediaKind = "video" | "audio";
export type LocalVideoMimeType = "video/mp4" | "video/webm" | "video/quicktime";
export type LocalAudioMimeType = "audio/mpeg" | "audio/wav" | "audio/mp4" | "audio/ogg" | "audio/flac";
export type LocalMediaMimeType = LocalVideoMimeType | LocalAudioMimeType;

export const LOCAL_MEDIA_HEADER_BYTES = 64;

export interface DetectedLocalMedia {
  readonly kind: LocalMediaKind;
  readonly mimeType: LocalMediaMimeType;
}

export interface LocalMediaStreamResponse {
  readonly streamUrl: string;
}

export function isRemoteRpcCaller(caller?: { readonly terminalPeer?: { readonly connectionId?: string } }): boolean {
  return Boolean(caller?.terminalPeer?.connectionId?.startsWith("remote:"));
}

export function assertLocalMediaConnection(caller: Parameters<typeof isRemoteRpcCaller>[0],
  code: typeof DETAIL_CODES.OPEN_PATH_UNAVAILABLE | typeof DETAIL_CODES.REVEAL_UNAVAILABLE = DETAIL_CODES.OPEN_PATH_UNAVAILABLE): void {
  if (isRemoteRpcCaller(caller)) throw notSupported("Local file actions are unavailable from a remote connection.", { code });
}

const mediaExtensions = new Set([".mp4", ".mov", ".webm", ".mp3", ".wav", ".m4a", ".ogg", ".flac"]);
const unsafeExtensions = new Set([
  ".exe", ".msi", ".msp", ".mst", ".com", ".scr", ".pif", ".dll", ".sys", ".bin", ".run",
  ".appimage", ".deb", ".rpm", ".apk", ".ipa", ".app", ".pkg", ".mpkg", ".dmg",
  ".command", ".tool", ".terminal", ".workflow", ".action", ".scpt", ".scptd", ".applescript",
  ".osas", ".mobileconfig", ".configprofile", ".sh", ".bash", ".zsh", ".fish", ".csh", ".tcsh",
  ".ksh", ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe", ".js", ".mjs", ".cjs",
  ".jse", ".ws", ".wsf", ".wsh", ".hta", ".jar", ".class", ".py", ".pyw", ".rb", ".pl", ".php",
  ".lnk", ".url", ".webloc", ".inetloc", ".fileloc", ".desktop", ".scf", ".library-ms",
  ".search-ms", ".reg", ".inf", ".cpl", ".msc", ".chm", ".hlp",
]);
const movieBoxes = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"]);
const machoHeaders = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

function extension(path: string): string {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function uint32(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
}

export function isSupportedLocalMediaExtension(fileNameOrPath: string): boolean {
  return mediaExtensions.has(extension(fileNameOrPath));
}

function isMpegAudio(header: Uint8Array): boolean {
  if (header.length >= 10 && ascii(header, 0, 3) === "ID3") {
    return header[3] >= 2 && header[3] <= 4 && header[4] < 0x20 &&
      header.subarray(6, 10).every(byte => (byte & 0x80) === 0);
  }
  return header.length >= 4 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0 &&
    ((header[1] >> 3) & 3) !== 1 && ((header[1] >> 1) & 3) !== 0 &&
    (header[2] >> 4) !== 0x0f && ((header[2] >> 2) & 3) !== 3;
}

export function detectLocalMediaFormat(fileNameOrPath: string, header: Uint8Array): DetectedLocalMedia | undefined {
  switch (extension(fileNameOrPath)) {
    case ".mp4":
      if (header.length >= 12 && ascii(header, 4, 4) === "ftyp" && (uint32(header) >= 8 || uint32(header) === 0))
        return { kind: "video", mimeType: "video/mp4" };
      break;
    case ".mov":
      if (header.length >= 12 && movieBoxes.has(ascii(header, 4, 4)) && (uint32(header) >= 8 || uint32(header) === 1))
        return { kind: "video", mimeType: "video/quicktime" };
      break;
    case ".webm":
      if (header.length >= 4 && uint32(header) === 0x1a45dfa3 &&
          ascii(header, 4, LOCAL_MEDIA_HEADER_BYTES - 4).includes("webm"))
        return { kind: "video", mimeType: "video/webm" };
      break;
    case ".mp3":
      if (isMpegAudio(header)) return { kind: "audio", mimeType: "audio/mpeg" };
      break;
    case ".wav":
      if (header.length >= 12 && ["RIFF", "RF64"].includes(ascii(header, 0, 4)) && ascii(header, 8, 4) === "WAVE")
        return { kind: "audio", mimeType: "audio/wav" };
      break;
    case ".m4a":
      if (header.length >= 12 && ascii(header, 4, 4) === "ftyp") return { kind: "audio", mimeType: "audio/mp4" };
      break;
    case ".ogg":
      if (ascii(header, 0, 4) === "OggS") return { kind: "audio", mimeType: "audio/ogg" };
      break;
    case ".flac":
      if (ascii(header, 0, 4) === "fLaC") return { kind: "audio", mimeType: "audio/flac" };
      break;
  }
}

export function isUnsafeSystemOpenTarget(fileNameOrPath: string, header: Uint8Array): boolean {
  const ext = extension(fileNameOrPath.replace(/[ .]+$/u, ""));
  const prefix = ascii(header, 0, 2);
  return !ext || unsafeExtensions.has(ext) || prefix === "#!" || prefix === "MZ" ||
    (header.length >= 4 && (uint32(header) === 0x7f454c46 || machoHeaders.has(uint32(header))));
}
