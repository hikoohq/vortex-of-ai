import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import { detectLocalMediaFormat, isRemoteRpcCaller, isSupportedLocalMediaExtension, isUnsafeSystemOpenTarget } from "../dist/index.js";

test("local media requires a supported extension and a matching container header", () => {
  const cases = [
    [".MP4", "000000186674797069736f6d", "video", "video/mp4"],
    [".mov", "000000017769646500000000", "video", "video/quicktime"],
    [".webm", "1a45dfa37765626d", "video", "video/webm"],
    [".mp3", "49443304000000000000", "audio", "audio/mpeg"],
    [".mp3", "fffb9064", "audio", "audio/mpeg"],
    [".wav", "524946460000000057415645", "audio", "audio/wav"],
    [".wav", "524636340000000057415645", "audio", "audio/wav"],
    [".m4a", "00000018667479704d344120", "audio", "audio/mp4"],
    [".ogg", "4f676753", "audio", "audio/ogg"],
    [".flac", "664c6143", "audio", "audio/flac"],
  ];
  for (const [extension, bytes, kind, mimeType] of cases) {
    const path = "C:\\样本\\片 段 #%"+extension;
    const header = Buffer.from(bytes, "hex");
    equal(isSupportedLocalMediaExtension(path), true);
    deepEqual(detectLocalMediaFormat(path, header), { kind, mimeType });
    equal(detectLocalMediaFormat("preview.txt", header), undefined);
  }
  for (const [name, header] of [
    ["spoof.mp4", Buffer.from("<html><script>")],
    ["spoof.mp3", Buffer.from("ID3 hello world")],
    ["spoof.mp3", Buffer.from("49443304000080000000", "hex")],
    ["spoof.mp3", Buffer.from("ffeb9064", "hex")],
    ["spoof.mp4", Buffer.from("000000046674797069736f6d", "hex")],
    ["spoof.mov", Buffer.from("000000186d6f6f6600000000", "hex")],
    ["spoof.webm", Buffer.concat([Buffer.from("1a45dfa3", "hex"), Buffer.alloc(60), Buffer.from("webm")])],
  ]) equal(detectLocalMediaFormat(name, header), undefined, name);
});

test("system opening rejects risky suffixes and executable signatures independently", () => {
  for (const path of ["test.command", "demo.SH. ", "test.exe", "test.webloc", "/has.ext/no-suffix", ".hidden"])
    equal(isUnsafeSystemOpenTarget(path, Buffer.from("text")), true, path);
  for (const hex of ["2321", "feedface", "feedfacf", "cefaedfe", "cffaedfe", "cafebabe", "7f454c46", "4d5a"])
    equal(isUnsafeSystemOpenTarget("demo.mp4", Buffer.from(hex, "hex")), true, hex);
  equal(isUnsafeSystemOpenTarget("readme.txt", Buffer.from("text")), false);
  equal(isRemoteRpcCaller(), false);
  equal(isRemoteRpcCaller({ terminalPeer: {} }), false);
  equal(isRemoteRpcCaller({ terminalPeer: { connectionId: "remote:desktop" } }), true);
});
