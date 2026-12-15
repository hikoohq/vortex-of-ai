import { createHash } from "node:crypto";
import { join } from "node:path";
import type { HarnessHistoryOptions, HarnessHistoryResult, HarnessMessage } from "@hikoo-core/ai-law-contracts";
import { readJsonFile, writeJsonAtomic } from "@hikoo-core/ai-tide-core";
import { checkNativeSessionId, limitHistory } from "@hikoo-core/ai-tide-core/adapter";

const file = (home: string, target: string, nativeId: string) => join(home, "market", "session-history",
  createHash("sha256").update(target + "\0" + checkNativeSessionId(nativeId)).digest("hex") + ".json");

export async function saveCommunityHistory(home: string, target: string, nativeId: string, messages: HarnessMessage[]) {
  const path = file(home, target, nativeId);
  const previous = await readJsonFile<HarnessMessage[]>(path, []);
  const all = new Map(previous.map(message => [message.id, message]));
  for (const message of messages) all.set(message.id, message);
  await writeJsonAtomic(path, [...all.values()]);
}

export async function readCommunityHistory(home: string, target: string, nativeId: string,
  { limit = 100, beforeId }: HarnessHistoryOptions = {}): Promise<HarnessHistoryResult | undefined> {
  const saved = await readJsonFile<HarnessMessage[]>(file(home, target, nativeId));
  if (!saved) return;
  const found = beforeId ? saved.findIndex(message => message.id === beforeId) : saved.length;
  const end = found < 0 ? saved.length : found;
  const messages = saved.slice(Math.max(0, end - limit), end);
  return limitHistory({ messages, truncated: end > messages.length, oldestId: messages[0]?.id });
}
