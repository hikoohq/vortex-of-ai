/**
 * Lightweight human-readable display name helpers shared across Hikoo UI
 * packages to keep raw machine IDs (e.g. `targetId`, `workspaceId`, `localId`)
 * out of user-facing labels, dropdowns, subtitles, and card metadata.
 */

const KNOWN_TARGET_LABELS: Readonly<Record<string, string>> = Object.freeze({
  "claude-code-cli": "Claude Code",
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  "codex-cli": "Codex",
  codex: "Codex",
  "codex-desktop": "Codex Desktop",
  "gemini-cli": "Gemini CLI",
  "opencode-cli": "OpenCode",
  opencode: "OpenCode",
  "cursor-cli": "Cursor",
  "cursor-agent": "Cursor",
  cursor: "Cursor",
  "windsurf-cli": "Windsurf",
  windsurf: "Windsurf",
  "antigravity-cli": "Antigravity",
  antigravity: "Antigravity",
  "aider-cli": "Aider",
  "qwen-code-cli": "Qwen Code",
  "kiro-cli": "Kiro",
  "cline-cli": "Cline",
  "copilot-cli": "GitHub Copilot",
  "amp-cli": "Amp",
  "droid-cli": "Droid",
  "goose-cli": "Goose",
  "pi-cli": "Pi",
  workbuddy: "WorkBuddy",
});

/**
 * Returns the first trimmed non-empty candidate label, or `fallback` when none
 * are usable. Never falls back to an unprovided raw machine ID.
 */
export function pickReadableLabel(
  candidates: readonly (string | null | undefined)[],
  fallback: string,
): string {
  for (const raw of candidates) {
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed) return trimmed;
    }
  }
  return fallback;
}

/**
 * Single-value shorthand for `pickReadableLabel([name], fallback)`.
 */
export function resolveReadableName(
  name: string | null | undefined,
  fallback: string,
): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed || fallback;
}

/**
 * Formats an option label for selectors without unconditionally appending raw
 * machine IDs. Only appends `disambiguator` when callers explicitly supply one
 * (for example, to tell duplicate display names apart).
 */
export function formatOptionLabel(
  name: string | null | undefined,
  fallback: string,
  disambiguator?: string | null,
): string {
  const base = resolveReadableName(name, fallback);
  const extra = typeof disambiguator === "string" ? disambiguator.trim() : "";
  return extra && extra !== base ? `${base} (${extra})` : base;
}

/**
 * Resolves a human-readable AI engine label from an optional display name and
 * target ID, avoiding raw `-cli` / slug machine identifiers in visible copy.
 */
export function formatTargetDisplayLabel(
  targetId: string | null | undefined,
  displayName?: string | null,
  fallback = "",
): string {
  const named = typeof displayName === "string" ? displayName.trim() : "";
  if (named) return named;
  const raw = typeof targetId === "string" ? targetId.trim() : "";
  if (!raw) return fallback;
  const known = KNOWN_TARGET_LABELS[raw.toLowerCase()];
  if (known) return known;
  if (fallback) return fallback;
  const cleaned = raw
    .replace(/-(cli|agent|adapter|harness)$/i, "")
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 2 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1)))
    .join(" ");
  return cleaned || fallback;
}
