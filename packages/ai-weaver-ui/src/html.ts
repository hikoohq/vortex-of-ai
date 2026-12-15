const ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch] ?? ch);
}

export function hasOwn(target: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

export function isBrowser(): boolean {
  return typeof window !== "undefined" && typeof document !== "undefined";
}

export function resolveElement<T extends Element = HTMLElement>(
  value: T | string | null | undefined,
  doc?: Document,
): T | null {
  if (!value) return null;
  if (typeof Element !== "undefined" && value instanceof Element) return value;
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (typeof value === "string" && targetDoc) {
    return targetDoc.querySelector<T>(value);
  }
  return null;
}
