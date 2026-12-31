import {
  formatSecretaryNotificationBody, formatSecretaryNotificationTitle, invalidArgument, isOfficialPluginId, isValidHikooId,
  normalizeLegacyBookmarkPageId, normalizeScenarioRef,
  SHELL_BOOKMARK_PAGE_IDS, type RpcCallContext, type ShellFocusPayload, type ShellMainSection, type UiPreferences,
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
  if (quickSwitchIndex !== undefined) {
    if (page !== "written-chat" || typeof quickSwitchIndex !== "number" ||
        !Number.isInteger(quickSwitchIndex) || quickSwitchIndex < 1 || quickSwitchIndex > 9) {
      throw invalidArgument("quickSwitchIndex must be a digit from 1 to 9 in the chat view.");
    }
    payload.quickSwitchIndex = quickSwitchIndex;
  }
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
): "navigate" | "focus" | "identityReferences" | "shell.windowFocusState" | "shell.nativeNotify" |
   "shell.secretaryNotifyReady" | "shell.setMobileDetailState" | undefined {
  if (!isOfficialPluginId(pluginId)) return;
  if (method === "shell.setMobileDetailState") return inMainShell && windowKind === "embedded" ? method : undefined;
  if (method === "shell.windowFocusState" || method === "shell.nativeNotify" || method === "shell.secretaryNotifyReady") {
    if (inMainShell && windowKind === "embedded" && pluginId === "hikoo.as-ai-has-written") return method;
    return;
  }
  const embedded = inMainShell && windowKind === "embedded";
  if (method === "shell.identityReferences" && canReadIdentityReferences &&
      (embedded || (!inMainShell && windowKind === "standalone"))) return "identityReferences";
  if (!embedded && !(popOutWithHost && windowKind === "standalone")) return;
  if (method === "shell.navigate") return "navigate";
  if (method === "shell.focusTerminal") return "focus";
}

export function nativeNotificationPayload(params: Record<string, unknown>) {
  const line = (key: "title" | "body", max: number) => {
    const value = params[key];
    if (typeof value !== "string" || value.length > max || !value.trim() || UNSAFE_NAVIGATION_LINE.test(value))
      throw invalidArgument(key + " must be a non-empty single line of at most " + max + " characters.");
    return value.trim();
  };
  const title = line("title", 80);
  const body = line("body", 120);
  const target = params.navigate;
  let navigate: ShellFocusPayload | undefined;
  if (target !== undefined) {
    if (!target || typeof target !== "object" || Array.isArray(target)) throw invalidArgument("Invalid notification navigation.");
    const { pageId, secretaryId } = normalizeNavigatePayload(target as Record<string, unknown>);
    if (pageId !== "written-chat" || !isValidHikooId(secretaryId))
      throw invalidArgument("Notification navigation requires a secretary in the chat view.");
    navigate = { pageId, section: "chat", secretaryId };
  }
  return { title, body, navigate };
}

export function secretaryReplyNotice(payload: unknown, prefs: UiPreferences) {
  const reply = payload as {
    secretaryId?: unknown; secretaryName?: unknown; text?: unknown; autoPatrolRoutine?: unknown;
  } | undefined;
  if (!isValidHikooId(reply?.secretaryId)) return;
  if (prefs.secretaryNotifySkipAutoPatrol !== false && reply.autoPatrolRoutine === true) return;
  const chinese = prefs.locale.startsWith("zh");
  return {
    title: formatSecretaryNotificationTitle(reply.secretaryName, chinese ? "秘书" : "Secretary"),
    body: formatSecretaryNotificationBody(reply.text, chinese ? "[图片/附件回复]" : "[Image/Attachment reply]"),
    navigate: { pageId: "written-chat", section: "chat", secretaryId: reply.secretaryId } as const,
  };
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
