import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { failedPrecondition, invalidArgument } from "@hikoo-core/ai-law-contracts";

const AVATAR_LIMIT = 512 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

function detectMimeType(data: Buffer): keyof typeof EXTENSIONS {
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (data.subarray(0, 3).equals(JPEG_SIGNATURE)) return "image/jpeg";
  if (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  throw invalidArgument("Avatar must be a PNG, JPEG, or WebP image.");
}

async function readAvatarFile(path: unknown): Promise<Buffer> {
  if (typeof path !== "string" || !isAbsolute(path)) throw invalidArgument("Avatar file path must be absolute.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw invalidArgument("Avatar must be a readable regular file."); });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size === 0 || info.size > AVATAR_LIMIT)
      throw invalidArgument("Avatar must be a regular file of at most 512 KB.");
    const data = Buffer.alloc(AVATAR_LIMIT + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return data.subarray(0, length);
  } finally {
    await file.close();
  }
}

export async function importAvatar(home: string, { dataBase64, mimeType, filePath }: Record<string, unknown>) {
  let data: Buffer;
  if (filePath !== undefined && dataBase64 === undefined && mimeType === undefined) {
    data = await readAvatarFile(filePath);
  } else if (filePath === undefined && typeof dataBase64 === "string" && typeof mimeType === "string") {
    if (dataBase64.length > Math.ceil(AVATAR_LIMIT / 3) * 4) throw invalidArgument("Avatar exceeds 512 KB.");
    data = Buffer.from(dataBase64, "base64");
    if (data.toString("base64") !== dataBase64) throw invalidArgument("Invalid base64 avatar.");
  } else {
    throw invalidArgument("Provide either filePath or dataBase64 with mimeType.");
  }
  if (!data.length || data.length > AVATAR_LIMIT) throw invalidArgument("Avatar must be between 1 byte and 512 KB.");
  const detected = detectMimeType(data);
  if (mimeType !== undefined && mimeType !== detected) throw invalidArgument("Avatar content does not match mimeType.");

  const name = createHash("sha256").update(data).digest("hex").slice(0, 16) + "." + EXTENSIONS[detected];
  const dir = join(home, "avatars");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw failedPrecondition("Expected a regular avatar directory.");
  const temp = join(dir, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, data, { mode: 0o600, flag: "wx" });
    await rename(temp, join(dir, name));
  } finally {
    await rm(temp, { force: true });
  }
  return { uri: "avatar://" + name, bytes: data.length, mimeType: detected };
}
