import { isDeepStrictEqual as equal } from "node:util";
import {
  invalidArgument, type ConflictItem, type ConflictResolution, type MergeChange, type MergeChangeSource, type MergePlan,
} from "@hikoo-core/ai-law-contracts";
import { mergeMarketText } from "./market-text.js";
import type { Document } from "./primitives.js";
export { marketAssetFingerprint, normalizeProviderPresetBaseline, stripPrivateMarketFields } from "./market-assets.js";

export const DEFAULT_MARKET_ARRAY_KEYS = {
  members: "id", models: "id", virtualModels: "id", routes: "gatewayId:model",
  tools: "kind:id", items: "kind:id", sharedTools: "kind:id",
} as const;

export interface MarketMergeOptions {
  arrayKeys?: Readonly<Record<string, string>>;
  textPaths?: readonly string[];
}

const isRecord = (value: unknown): value is Document => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value: Document | undefined, key: string) => value && Object.hasOwn(value, key) ? value[key] : undefined;
const pointer = (parts: string[]) => parts.map((part) => "/" + part.replaceAll("~", "~0").replaceAll("/", "~1")).join("");
const defaultTextFields = ["rules", "systemPrompt", "soul"];

function keyed(value: unknown, selector: string): Map<string, Document> | undefined {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) return;
  const fields = selector.split(":");
  const result = new Map<string, Document>();
  for (const item of value) {
    if (!isRecord(item)) return;
    const parts = fields.map((field) => own(item, field) ?? (selector === "gatewayId:model" && field === "model" ? "" : undefined));
    if (!parts.every((part) => typeof part === "string")) return;
    const key = JSON.stringify(parts);
    if (result.has(key)) return;
    result.set(key, item);
  }
  return result;
}

function arrayOrder(base: Map<string, Document>, local: Map<string, Document>, upstream: Map<string, Document>) {
  const shared = new Set([...base.keys()].filter((id) => local.has(id) && upstream.has(id)));
  const localShared = [...local.keys()].filter((id) => shared.has(id));
  const upstreamShared = [...upstream.keys()].filter((id) => shared.has(id));
  const localMoved = !equal([...shared], localShared);
  const upstreamMoved = !equal([...shared], upstreamShared);
  if (localMoved && upstreamMoved && !equal(localShared, upstreamShared)) return;
  const [primary, secondary] = localMoved ? [local, upstream] : [upstream, local];
  const order = [...primary.keys()];
  let insertAt = 0;
  for (const id of secondary.keys()) {
    const index = order.indexOf(id);
    if (index >= 0) insertAt = index + 1;
    else order.splice(insertAt++, 0, id);
  }
  return { order, localMoved, upstreamMoved };
}

/** Paths and conflict IDs are JSON Pointers into the plan's merged payload. */
export function threeWayMerge<T extends Document>(
  base: Document | null | undefined, local: T, upstream: Document, options: MarketMergeOptions = {},
): MergePlan<T> {
  const changes: MergeChange[] = [], conflicts: ConflictItem[] = [];
  const degradedTwoWay = base == null;
  const selectors: Readonly<Record<string, string>> = { ...DEFAULT_MARKET_ARRAY_KEYS, ...options.arrayKeys };

  function merge(b: unknown, l: unknown, u: unknown, parts: string[], arrayEntry = false): unknown {
    if (equal(l, u) && (degradedTwoWay || equal(b, u))) return l;
    const field = parts.at(-1) ?? "";
    const path = pointer(parts);
    const file = parts.length === 2 && parts[0] === "files";
    const text = file || defaultTextFields.includes(field) ||
      options.textPaths?.some((value) => value === path || value === parts.join(".")) ||
      [b, l, u].some((value) => typeof value === "string" && value.includes("\n"));
    const kind = file ? "file" : text ? "text" : "value";
    const record = (source: MergeChangeSource, result: unknown) => {
      const before = source === "local-kept" || source === "conflict" || equal(l, u) ? b : l;
      const after = source === "conflict" ? (u === undefined ? l : u) : result;
      const values = { path, kind, base: b, local: l, upstream: u } as const;
      changes.push({ ...values, op: before === undefined ? "added" : after === undefined ? "removed" : "modified", source });
      if (source === "conflict") conflicts.push({ ...values, id: path });
      return result;
    };

    if (isRecord(l) && isRecord(u) && (b === undefined || isRecord(b))) {
      const keys = new Set([...Object.keys(b ?? {}), ...Object.keys(l), ...Object.keys(u)]);
      return Object.fromEntries([...keys].flatMap((key) => {
        const value = merge(own(b, key), own(l, key), own(u, key), [...parts, key]);
        return value === undefined ? [] : [[key, value]];
      }));
    }
    const selector = Object.hasOwn(selectors, path) ? selectors[path] : Object.hasOwn(selectors, field) ? selectors[field] : undefined;
    if (!degradedTwoWay && selector && Array.isArray(l) && Array.isArray(u)) {
      const bm = keyed(b, selector), lm = keyed(l, selector), um = keyed(u, selector);
      if (bm && lm && um) {
        const order = arrayOrder(bm, lm, um);
        if (order) {
          const items: unknown[] = [];
          for (const id of order.order) {
            const item = merge(bm.get(id), lm.get(id), um.get(id), [...parts, String(items.length)], true);
            if (item !== undefined) items.push(item);
          }
          if (order.localMoved || order.upstreamMoved) record(order.upstreamMoved ? "upstream" : "local-kept", items);
          return items;
        }
      }
    }
    if (!degradedTwoWay) {
      if (equal(b, u)) return record("local-kept", l);
      if (equal(b, l) || equal(l, u)) return record("upstream", u);
      if (text && typeof b === "string" && typeof l === "string" && typeof u === "string") {
        const merged = mergeMarketText(b, l, u);
        if (merged !== undefined) return record("upstream", merged);
      }
    }
    return record("conflict", arrayEntry && l === undefined ? u : l);
  }

  const merged = structuredClone(merge(base ?? undefined, local, upstream, [])) as T;
  return {
    status: conflicts.length ? "conflicts" : changes.some((change) => change.source === "upstream") ? "clean" : "up-to-date",
    ...(degradedTwoWay && { degradedTwoWay }),
    changes, conflicts, merged,
  };
}

export function applyResolutions<T extends Document>(
  plan: MergePlan<T>, resolutions: Readonly<Record<string, ConflictResolution>>,
): T {
  const result = structuredClone(plan.merged);
  // Reverse traversal keeps array positions stable when a resolution removes an item.
  for (const conflict of [...plan.conflicts].reverse()) {
    const resolution = Object.hasOwn(resolutions, conflict.id) ? resolutions[conflict.id] : undefined;
    if (!resolution || !["local", "upstream", "custom"].includes(resolution.choice) ||
        (resolution.choice === "custom" && !Object.hasOwn(resolution, "customValue"))) {
      throw invalidArgument("An explicit resolution is required for " + conflict.path);
    }
    const value = resolution.choice === "custom" ? resolution.customValue : conflict[resolution.choice];
    const parts = conflict.path.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
    const key = parts.pop()!;
    let parent: Document | unknown[] = result;
    for (const part of parts) {
      const child: unknown = Object.hasOwn(parent, part) ? (parent as Document)[part] : undefined;
      if (!isRecord(child) && !Array.isArray(child)) throw invalidArgument("Invalid merge conflict path: " + conflict.path);
      parent = child;
    }
    if (Array.isArray(parent) && value === undefined) parent.splice(Number(key), 1);
    else if (value === undefined) delete (parent as Document)[key];
    else Object.defineProperty(parent, key, { value: structuredClone(value), writable: true, enumerable: true, configurable: true });
  }
  return result;
}
