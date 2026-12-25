import {
  invalidArgument, isOfficialPluginId, isValidHikooId, normalizeLegacyBookmarkPageId, normalizeScenarioRef,
  SHELL_BOOKMARK_PAGE_IDS, type RpcCallContext, type ShellFocusPayload, type ShellMainSection,
} from "@hikoo-core/ai-law-contracts";

const MAIN_SECTIONS = new Set(["chat", "secretary", "groups", "templates", "historian", "usage"]);
const UNSAFE_NAVIGATION_LINE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

export function mainSectionPayload(params: Record<string, unknown>) {
  const { section, workspaceId, secretaryId } = params;
  if (typeof section !== "string" || !MAIN_SECTIONS.has(section) ||
      (workspaceId !== undefined && typeof workspaceId !== "string") ||
      (secretaryId !== undefined && typeof secretaryId !== "string")) {
    throw invalidArgument("Expected a main section and optional workspaceId or secretaryId strings.");
  }
  return { section, ...(workspaceId !== undefined ? { workspaceId } : {}), ...(secretaryId !== undefined ? { secretaryId } : {}) };
}

export function normalizeNavigatePayload(params: Record<string, unknown>, legacyEvaluationRoute = false): ShellFocusPayload {
  const { pageId, section, tab, returnPageId, selectedHarnessId, cwd, quickSwitchIndex } = params;
  if (section !== undefined && (typeof section !== "string" || !MAIN_SECTIONS.has(section)))
    throw invalidArgument("Invalid main section.");
  const legacyMarketEvaluation = pageId === "market" &&
    (tab === "evaluate" || tab === "evaluation" || tab === "scenarios");
  const legacyPluginSettings = pageId === "settings" && tab === "plugins";
  const legacyCliWorkbench = pageId === "cli-workbench";
  let target = typeof pageId === "string" ? normalizeLegacyBookmarkPageId(pageId) : undefined;
  if (pageId === undefined && section !== undefined) {
    target = "written-" + section;
  } else if (legacyCliWorkbench) {
    target = "written-chat";
  } else if (legacyMarketEvaluation || legacyEvaluationRoute) {
    target = "evaluation";
  } else if (legacyPluginSettings || (pageId === "plugin-hikoo-path-of-ai" && tab === "publish")) {
    target = "market";
  }
  const page = SHELL_BOOKMARK_PAGE_IDS.find((id) => id === target);
  if (!page) throw invalidArgument("Expected a valid bookmark pageId or main section.");
  if (pageId !== undefined && section !== undefined && page !== "written-" + section) throw invalidArgument("pageId does not match section.");
  const payload: ShellFocusPayload = { pageId: page };
  if (page.startsWith("written-")) payload.section = page.slice("written-".length) as ShellMainSection;
  for (const key of [
    "workspaceId",
    "secretaryId",
    "tab",
    "itemId",
    "intentId",
    "intentVersion",
    "intentCommit",
    "action",
  ] as const) {
    const value = params[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 128 || UNSAFE_NAVIGATION_LINE.test(value))
      throw invalidArgument(key + " must be a single line of at most 128 characters.");
    payload[key] = key === "tab" && legacyPluginSettings ? "installed" : value;
  }
  if (legacyCliWorkbench && payload.tab === undefined) {
    payload.tab = "cli-groups";
  }
  if (returnPageId !== undefined) {
    const migrated = typeof returnPageId === "string" ? normalizeLegacyBookmarkPageId(returnPageId) : undefined;
    // Return targets accept the evaluation and legacy cli-workbench aliases and otherwise require canonical IDs.
    const normalizedReturn =
      migrated === "evaluation" || (returnPageId === "cli-workbench" && migrated === "written-chat")
        ? migrated
        : returnPageId;
    const returnPage = SHELL_BOOKMARK_PAGE_IDS.find((id) => id === normalizedReturn);
    if (!returnPage) throw invalidArgument("Invalid returnPageId.");
    payload.returnPageId = returnPage;
  }
  if (params.companionScenarioRef !== undefined) {
    const ref = normalizeScenarioRef(params.companionScenarioRef);
    if (!ref) throw invalidArgument("Invalid companionScenarioRef.");
    payload.companionScenarioRef = ref;
  }
  if (selectedHarnessId !== undefined) {
    if (!isValidHikooId(selectedHarnessId)) throw invalidArgument("Invalid selectedHarnessId.");
    payload.selectedHarnessId = selectedHarnessId;
  }
  if (quickSwitchIndex !== undefined) {
    if (typeof quickSwitchIndex !== "number" || !Number.isInteger(quickSwitchIndex) || quickSwitchIndex < 1 || quickSwitchIndex > 9)
      throw invalidArgument("quickSwitchIndex must be an integer from 1 to 9.");
    payload.quickSwitchIndex = quickSwitchIndex;
  }
  if (cwd !== undefined) {
    if (typeof cwd !== "string" || !cwd.trim() || cwd.length > 1024 || UNSAFE_NAVIGATION_LINE.test(cwd))
      throw invalidArgument("cwd must be a non-empty single line of at most 1024 characters.");
    payload.cwd = cwd;
  }
  if (params.firstTask !== undefined) {
    const rawTask = params.firstTask;
    if (
      typeof rawTask !== "string" ||
      !rawTask.trim() ||
      rawTask.length > 2000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(rawTask)
    ) {
      throw invalidArgument("firstTask must be plain text of at most 2000 characters.");
    }
    payload.firstTask = rawTask.trim();
  }
  if (payload.tab === "resume-seat" && (page !== "written-chat" ||
      !isValidHikooId(payload.workspaceId) || !isValidHikooId(payload.itemId) || !payload.intentId)) {
    throw invalidArgument("A seat resume requires its workspace, member and record in the chat view.");
  }
  return payload;
}

export function pluginHostRoute(
  method: string, { pluginId, windowKind }: Pick<RpcCallContext, "windowKind"> & { pluginId?: string },
  { inMainShell, popOutWithHost, canReadIdentityReferences }: {
    inMainShell: boolean; popOutWithHost: boolean; canReadIdentityReferences: boolean;
  },
): "navigate" | "focus" | "identityReferences" | undefined {
  if (!isOfficialPluginId(pluginId)) return;
  if (!(inMainShell && windowKind === "embedded") && !(popOutWithHost && windowKind === "standalone")) return;
  if (method === "shell.navigate") return "navigate";
  if (method === "shell.focusTerminal") return "focus";
  if (method === "shell.identityReferences" && canReadIdentityReferences) return "identityReferences";
}

export function terminalFocusId(value: unknown): string | undefined {
  if (value !== undefined && (typeof value !== "string" || !value.trim())) throw invalidArgument("Invalid terminalId.");
  return value;
}

export function identityReferenceTarget({ identityId, harnessId }: Record<string, unknown>) {
  if (identityId !== undefined && (typeof identityId !== "string" || !isValidHikooId(identityId.trim())))
    throw invalidArgument("Invalid identityId.");
  if (harnessId !== undefined && (typeof harnessId !== "string" || !isValidHikooId(harnessId.trim())))
    throw invalidArgument("Invalid harnessId.");
  return { identityId: identityId?.trim(), harnessId: harnessId?.trim() };
}
