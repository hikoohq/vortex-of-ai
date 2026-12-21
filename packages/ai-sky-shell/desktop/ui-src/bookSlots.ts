import { escapeHtml, type BookCapabilityDescriptor } from "@hikoo-core/ai-weaver-ui";
import { SHELL_SLOTS, isBuiltinSlot } from "./types.js";

export const BUILTIN_PAGE_IDS = new Set<string>(
  SHELL_SLOTS.filter((slot) => isBuiltinSlot(slot)).map((slot) => slot.pageId),
);

export interface BookPortalSlots {
  workArea: HTMLElement | null;
  capabilityRailFooter: HTMLElement | null;
  utilityMoreSlot: HTMLElement | null;
  catalogContent: HTMLElement | null;
  cliWorkbenchContent: HTMLElement | null;
  evaluationComingSoonContent: HTMLElement | null;
  feedbackContent: HTMLElement | null;
  settingsPanel: HTMLElement | null;
  settingsContent: HTMLElement | null;
  embeddedHosts: Record<string, HTMLElement>;
  embeddedStaleSlots: Record<string, HTMLElement>;
}

export function renderBookPageShell(capability: BookCapabilityDescriptor): string {
  if (capability.id === "cli-workbench") {
    return `<section class="capability-page book-tab-page paper-drawer-host hikoo-cli-workbench-page" id="panel-cli-workbench" hidden>
      <div class="hikoo-tabbed-host" id="cli-workbench-content"></div>
    </section>`;
  }
  if (capability.id === "evaluation" && BUILTIN_PAGE_IDS.has("evaluation")) {
    return `<section class="capability-page book-tab-page paper-drawer-host hikoo-evaluation-cs-page" id="panel-evaluation" hidden>
      <div class="hikoo-evaluation-cs-host" id="evaluation-coming-soon-content"></div>
    </section>`;
  }
  if (capability.id === "feedback") {
    return `<section class="capability-page book-tab-page paper-drawer-host hikoo-tabbed-page" id="panel-feedback" hidden>
      <div class="hikoo-tabbed-host" id="feedback-content"></div>
    </section>`;
  }
  if (capability.id === "settings") {
    return `<section class="capability-page book-tab-page paper-drawer-host hikoo-tabbed-page" id="panel-settings" hidden>
      <div class="hikoo-tabbed-host" id="settings-content"></div>
    </section>`;
  }
  const id = escapeHtml(capability.id);
  return `<section class="capability-page book-embedded-page" id="panel-${id}" hidden>
    <div class="hikoo-embed-stale-slot" data-embedded-stale="${id}"></div>
    <div class="book-embedded-page-body" data-embedded-host="${id}"></div>
  </section>`;
}

export function queryBookSlots(embeddedPageIds: readonly string[]): BookPortalSlots {
  const embeddedHosts: Record<string, HTMLElement> = {};
  const embeddedStaleSlots: Record<string, HTMLElement> = {};
  for (const pageId of embeddedPageIds) {
    const escaped = CSS.escape(pageId);
    const el = document.querySelector<HTMLElement>(`[data-embedded-host="${escaped}"]`);
    if (el) embeddedHosts[pageId] = el;
    const staleSlot = document.querySelector<HTMLElement>(`[data-embedded-stale="${escaped}"]`);
    if (staleSlot) embeddedStaleSlots[pageId] = staleSlot;
  }
  return {
    workArea: document.getElementById("work-area"),
    capabilityRailFooter: document.getElementById("capability-rail-footer"),
    utilityMoreSlot: document.getElementById("sky-utility-more-slot"),
    catalogContent: document.getElementById("catalog-content"),
    cliWorkbenchContent: document.getElementById("cli-workbench-content"),
    evaluationComingSoonContent: document.getElementById("evaluation-coming-soon-content"),
    feedbackContent: document.getElementById("feedback-content"),
    settingsPanel: document.getElementById("panel-settings"),
    settingsContent: document.getElementById("settings-content"),
    embeddedHosts,
    embeddedStaleSlots,
  };
}
