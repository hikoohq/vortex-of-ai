import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isValidHikooId } from "@hikoo-core/ai-law-contracts";
import type { Document } from "./primitives.js";

export interface HarnessAssetSource {
  harnessId: string;
  targetId: string;
  displayName: string;
  sourcePath: string;
  origin?: "native" | "plugin";
}

export const harnessNativeLinksPath = (home: string) => join(home, "local", "harness-native-links.json");

export async function readHarnessNativeLinks(home: string): Promise<{
  skills: Record<string, HarnessAssetSource>; mcps: Record<string, HarnessAssetSource>;
}> {
  const file = await readFile(harnessNativeLinksPath(home), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const links = file === undefined ? undefined : JSON.parse(file)?.links;
  return { skills: links?.skills ?? {}, mcps: links?.mcps ?? {} };
}

export function readMcpHarnessSource(doc: Document | null | undefined): HarnessAssetSource | null {
  const value = doc?.["x-hikoo-harness-source"] as Partial<HarnessAssetSource> | undefined;
  if (!isValidHikooId(value?.harnessId) || !isValidHikooId(value?.targetId) ||
      typeof value?.displayName !== "string" || typeof value.sourcePath !== "string") return null;
  const { harnessId, targetId, displayName, sourcePath, origin } = value;
  return { harnessId, targetId, displayName, sourcePath, ...(origin === "native" || origin === "plugin" ? { origin } : {}) };
}
