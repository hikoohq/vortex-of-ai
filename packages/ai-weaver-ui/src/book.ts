import { escapeHtml } from "./html.js";
import { FoldingSheet } from "./folding-sheet.js";
import { motion } from "./theme.js";

const SINGLE_SHEET_DURATION = 680;
const MIN_SHEET_DURATION = 420;
const SHEET_DURATION_STEP = 18;
const STAGGER_INITIAL = 150;
const STAGGER_DECAY = 0.76;
const STAGGER_FLOOR = 24;
const MAX_TOTAL_STAGGER = 680;
export const MAX_PAGE_TURN_SHEETS = 6;
const EDGE_FADE_WIDTH = 6;
const PREPARE_WATCHDOG_MS = 900;

export interface PageTurnSheetTiming {
  start: number;
  duration: number;
}

/**
 * Computes accelerating per-sheet start offsets and durations for an N-sheet turn.
 * Each subsequent sheet launches faster than the previous one ("越翻越快"), while
 * keeping total riffle time crisp even when jumping across many bookmarks.
 */
export function computePageTurnSchedule(count: number): PageTurnSheetTiming[] {
  if (count <= 0) return [];
  if (count === 1) return [{ start: 0, duration: SINGLE_SHEET_DURATION }];
  const duration = Math.round(Math.max(MIN_SHEET_DURATION, SINGLE_SHEET_DURATION - (count - 1) * SHEET_DURATION_STEP));
  const gaps: number[] = [];
  let rawSum = 0;
  for (let i = 0; i < count - 1; i += 1) {
    const gap = Math.max(STAGGER_FLOOR, STAGGER_INITIAL * Math.pow(STAGGER_DECAY, i));
    gaps.push(gap);
    rawSum += gap;
  }
  const scale = rawSum > MAX_TOTAL_STAGGER ? MAX_TOTAL_STAGGER / rawSum : 1;
  const schedule: PageTurnSheetTiming[] = [{ start: 0, duration }];
  let cursor = 0;
  for (const gap of gaps) {
    cursor += gap * scale;
    schedule.push({ start: Math.round(cursor), duration });
  }
  return schedule;
}

export interface BookPageDescriptor {
  id: string;
}

export interface BookCapabilityDescriptor {
  id: string;
  label: string;
  /** Optional full name for tooltip & aria-label when `label` is shortened for the narrow rail. */
  title?: string;
  icon: string;
  entry?: string;
}

export interface BookPageFaceImage {
  dataUrl: string;
  width: number;
  height: number;
  offsetX?: number;
  offsetY?: number;
}

export interface BookPageTurnPlan {
  ids: string[];
  targetId: string;
  forward: boolean;
}

export interface BookPreparedPageTurn {
  images?: Record<string, BookPageFaceImage>;
  cancelAnimation?: boolean;
}

export interface CreateBookOptions {
  pages: BookPageDescriptor[];
  capabilities: BookCapabilityDescriptor[];
  homePageId?: string;
  initialPage?: string;
  workspaceId?: string;
  railId?: string;
  tabsId?: string;
  panelsId?: string;
  catalogReturnId?: string;
  workbenchId?: string;
  byId?: (id: string) => HTMLElement | null;
  icon?: (name: string, className?: string) => string;
  pageMarkup?: (capability: BookCapabilityDescriptor) => string;
  onReturnToCatalog?: () => void;
  onPageTransitionStart?: (id: string, token: number) => void;
  onPageTurnCancel?: () => void;
  onPreparePageTurn?: (info: {
    plan: BookPageTurnPlan;
    rect: { x: number; y: number; width: number; height: number };
    token: number;
  }) => Promise<BookPreparedPageTurn | null | undefined> | BookPreparedPageTurn | null | undefined;
  onPageTurnBegin?: (info: { token: number }) => Promise<void> | void;
  onPageSettled?: (id: string) => void;
}

export interface BookController {
  selectPage(id: string, animate?: boolean): Promise<void>;
  finishPageTurn(options?: { invalidate?: boolean }): void;
  setRailVisible(visible: boolean): void;
  activePage(): string;
  displayedPage(): string;
  destroy(): void;
}

interface ActiveTurn {
  stage: HTMLDivElement;
  sheets: Array<{ sheet: FoldingSheet; forward: boolean; start: number; duration: number }>;
  frame: number;
}

export function createBook(options: CreateBookOptions): BookController {
  const homePageId = options.homePageId ?? "home";
  const pages = [...options.pages];
  const capabilities = [...options.capabilities];
  const byId = options.byId ?? ((id: string) => document.getElementById(id));
  const renderIcon =
    options.icon ??
    ((name: string, className = "") =>
      `<svg class="icon ${escapeHtml(className)}" aria-hidden="true"><use href="#i-${escapeHtml(name)}"/></svg>`);
  const pageMarkup = options.pageMarkup ?? (() => "");

  const workspace = byId(options.workspaceId ?? "workspace");
  const capabilityRail = byId(options.railId ?? "capability-rail");
  const capabilityTabs = byId(options.tabsId ?? "capability-tabs");
  const capabilityPanels = byId(options.panelsId ?? "capability-panels");
  const catalogReturn = byId(options.catalogReturnId ?? "catalog-return");
  const workArea = workspace?.querySelector<HTMLElement>(".work-area") ?? null;
  const workbench = byId(options.workbenchId ?? `panel-${homePageId}`);

  if (!workspace || !capabilityTabs || !capabilityPanels || !workArea) {
    throw new Error("createBook requires workspace, capability-tabs, capability-panels, and .work-area elements.");
  }

  let activePage = options.initialPage ?? homePageId;
  let displayedPage = activePage;
  let pageTurn: ActiveTurn | undefined;
  let pageTurnPlan: BookPageTurnPlan | undefined;
  let pageTurnWatchdog: ReturnType<typeof setTimeout> | undefined;
  let selectionToken = 0;

  workspace.classList.toggle("is-rail-hidden", Boolean(capabilityRail?.hidden));

  function buildNavigation(): void {
    capabilityTabs!.innerHTML = capabilities
      .map(
        ({ id, label, title, icon, entry }, index) => {
          const fullTitle = title ?? label;
          return `<button type="button" id="tab-${escapeHtml(id)}" data-page="${escapeHtml(id)}" data-page-id="${escapeHtml(id)}"${entry ? ` data-entry="${escapeHtml(entry)}"` : ""} title="${escapeHtml(fullTitle)}" aria-label="${escapeHtml(fullTitle)}" role="tab" aria-controls="panel-${escapeHtml(id)}" aria-selected="false" tabindex="${index ? -1 : 0}">
        ${renderIcon(icon)}<span>${escapeHtml(label)}</span>
      </button>`;
        },
      )
      .join("");
    capabilityPanels!.innerHTML = capabilities.map((capability) => pageMarkup(capability)).join("");
  }

  function clearPageTurnWatchdog(): void {
    if (pageTurnWatchdog === undefined) return;
    clearTimeout(pageTurnWatchdog);
    pageTurnWatchdog = undefined;
  }

  function endPageTurn(invalidate: boolean): void {
    const turn = pageTurn;
    const hadPlan = pageTurnPlan !== undefined;
    const wasInert = workArea!.inert;
    pageTurn = undefined;
    pageTurnPlan = undefined;
    clearPageTurnWatchdog();
    workArea!.inert = false;
    if (turn) cancelAnimationFrame(turn.frame);
    for (const stage of workArea!.querySelectorAll(".page-turn-stage")) stage.remove();
    if (!invalidate || (!turn && !hadPlan && !wasInert) || !options.onPageTurnCancel) return;
    try {
      options.onPageTurnCancel();
    } catch {
      // Integration hooks must not interrupt book cancellation.
    }
  }

  function finishPageTurn({ invalidate = false }: { invalidate?: boolean } = {}): void {
    selectionToken += 1;
    const plan = pageTurnPlan;
    const targetId = plan ? plan.targetId : activePage || displayedPage;
    endPageTurn(invalidate);
    showPageContent(targetId);
    notifySettled(targetId);
  }

  function paintPageFace(target: HTMLElement, image?: BookPageFaceImage): void {
    target.replaceChildren();
    target.classList.toggle("has-page-turn-face-image", Boolean(image?.dataUrl));
    if (!image?.dataUrl) return;
    const layer = document.createElement("div");
    layer.className = "page-turn-face-image";
    layer.style.left = `${image.offsetX ?? 0}px`;
    layer.style.top = `${image.offsetY ?? 0}px`;
    layer.style.width = `${image.width}px`;
    layer.style.height = `${image.height}px`;
    layer.style.backgroundImage = `url("${image.dataUrl}")`;
    layer.style.backgroundSize = `${image.width}px ${image.height}px`;
    target.append(layer);
  }

  function notifyTransitionStart(id: string, token: number): void {
    if (!options.onPageTransitionStart) return;
    try {
      options.onPageTransitionStart(id, token);
    } catch {
      // Ignore hook errors.
    }
  }

  function notifySettled(id: string): void {
    if (!options.onPageSettled) return;
    try {
      options.onPageSettled(id);
    } catch {
      // Ignore hook errors.
    }
  }

  function showPageContent(id: string): void {
    if (workbench) workbench.hidden = id !== homePageId;
    capabilityPanels!.hidden = id === homePageId;
    for (const tab of Array.from(capabilityTabs!.children)) {
      if (!(tab instanceof HTMLElement)) continue;
      const controls = tab.getAttribute("aria-controls");
      const panel = controls ? byId(controls) : null;
      if (panel) panel.hidden = tab.dataset.page !== id;
    }
    displayedPage = id;
  }

  function selectPageTab(id: string): void {
    activePage = id;
    for (const tab of Array.from(capabilityTabs!.children)) {
      if (!(tab instanceof HTMLElement)) continue;
      const selected = tab.dataset.page === id;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected) tab.scrollIntoView?.({ block: "nearest" });
    }
    if (!capabilityTabs!.querySelector('[aria-selected="true"]')) {
      const first = capabilityTabs!.firstElementChild;
      if (first instanceof HTMLElement) first.tabIndex = 0;
    }
  }

  function applyPageState(id: string): void {
    selectPageTab(id);
    showPageContent(id);
  }

  function pageTurnPlanFor(previousId: string, id: string): BookPageTurnPlan | null {
    return planPageTurn(pages.map((page) => page.id), previousId, id, homePageId);
  }

  function drawPageSheet(
    sheet: FoldingSheet,
    geometry: { width: number; height: number; activeWidth: number },
    progress: number,
  ): void {
    const { height, activeWidth } = geometry;
    const distance = 2 * activeWidth * progress;
    const lift = -Math.min(distance * 0.5, height * 0.38) * (1 - progress);
    const remaining = activeWidth * (1 - progress);
    const edge = Math.min(1, Math.max(0, remaining / EDGE_FADE_WIDTH));
    sheet.root.style.opacity = edge >= 1 ? "" : edge.toFixed(3);
    sheet.draw({ spine: "left", width: activeWidth, height, progress, grabY: height, lift });
  }

  const nextFrame = (): Promise<number> => new Promise((resolve) => requestAnimationFrame(resolve));

  async function runPageTurn(
    plan: BookPageTurnPlan,
    prepared: BookPreparedPageTurn | null | undefined,
    token: number,
  ): Promise<boolean> {
    if (token !== selectionToken) return false;
    pageTurnPlan = plan;
    const images = prepared?.images ?? {};
    const leavingId = plan.ids[0];
    const targetId = plan.targetId;
    const stage = document.createElement("div");
    stage.className = "page-turn-stage";
    stage.setAttribute("aria-hidden", "true");
    stage.inert = true;
    workArea!.append(stage);
    const rect = stage.getBoundingClientRect();
    const geometry = { width: rect.width, height: rect.height, left: 0, activeWidth: rect.width };
    if (!geometry.width || !geometry.height) {
      finishPageTurn();
      return false;
    }
    if (!plan.forward) {
      const underneath = document.createElement("div");
      underneath.className = "page-turn-underneath";
      underneath.style.zIndex = "0";
      stage.append(underneath);
      paintPageFace(underneath, images[leavingId]);
    } else if (images[targetId]?.dataUrl) {
      const underneath = document.createElement("div");
      underneath.className = "page-turn-underneath";
      underneath.style.zIndex = "0";
      stage.append(underneath);
      paintPageFace(underneath, images[targetId]);
    }
    const count = plan.ids.length - 1;
    const schedule = computePageTurnSchedule(count);
    const sheets: Array<{ sheet: FoldingSheet; forward: boolean; start: number; duration: number }> = [];
    for (let index = 0; index < count; index += 1) {
      const fromId = plan.ids[index];
      const toId = plan.ids[index + 1];
      const faceId = plan.forward ? fromId : toId;
      const sheet = new FoldingSheet(document, { shadow: 0.26, gutter: 0, lift: 55 });
      sheet.turnedSlot.classList.add("page-back-print");
      const paperIndex = pages.findIndex((page) => page.id === faceId);
      sheet.turnedSlot.classList.toggle("page-back-ginkgo", paperIndex % 2 === 1);
      sheet.root.style.zIndex = String(100 + (plan.forward ? count - index : index));
      sheet.place(geometry.left, geometry.activeWidth, geometry.height);
      sheet.show();
      stage.append(sheet.root);
      // Intermediate sheets stay clean textured paper; only the leaving sheet (forward) or arriving
      // target sheet (backward, from bitmap cache) paints a bitmap face — never DOM clones.
      const showsFaceBitmap = plan.forward ? index === 0 : index === count - 1;
      paintPageFace(sheet.restingSlot, showsFaceBitmap ? images[faceId] : undefined);
      const timing = schedule[index] ?? { start: 0, duration: SINGLE_SHEET_DURATION };
      sheets.push({ sheet, forward: plan.forward, start: timing.start, duration: timing.duration });
    }
    const turn: ActiveTurn = { stage, sheets, frame: 0 };
    pageTurn = turn;
    for (const item of sheets) drawPageSheet(item.sheet, geometry, item.forward ? 0 : 1);
    await nextFrame();
    if (token !== selectionToken || pageTurn !== turn) return false;
    showPageContent(plan.targetId);
    await nextFrame();
    if (token !== selectionToken || pageTurn !== turn) return false;
    if (options.onPageTurnBegin) {
      try {
        await options.onPageTurnBegin({ token });
      } catch {
        // Proceed with animation even if host overlay exit fails.
      }
    }
    if (token !== selectionToken || pageTurn !== turn) return false;
    clearPageTurnWatchdog();
    const started = performance.now();
    const total = Math.max(...sheets.map((item) => item.start + item.duration), 0);
    pageTurnWatchdog = setTimeout(() => finishPageTurn(), total + 300);

    const tick = (now: number): void => {
      if (pageTurn !== turn) return;
      try {
        const elapsed = now - started;
        let done = true;
        for (const item of sheets) {
          const time = Math.min(1, Math.max(0, (elapsed - item.start) / item.duration));
          const eased = time * time * (3 - 2 * time);
          drawPageSheet(item.sheet, geometry, item.forward ? eased : 1 - eased);
          if (time < 1) done = false;
        }
        if (done) {
          finishPageTurn();
          return;
        }
        turn.frame = requestAnimationFrame(tick);
      } catch {
        finishPageTurn();
      }
    };
    turn.frame = requestAnimationFrame(tick);
    return true;
  }

  async function selectPage(id: string, animate = false): Promise<void> {
    const token = ++selectionToken;
    endPageTurn(true);
    notifyTransitionStart(id, token);
    const previousId = displayedPage;
    const flip =
      animate &&
      previousId !== id &&
      !motion.reduced() &&
      pages.some((page) => page.id === previousId) &&
      pages.some((page) => page.id === id) &&
      typeof CSS !== "undefined" &&
      CSS.supports("clip-path", "polygon(0 0, 100% 0, 0 100%)");
    if (!flip) {
      applyPageState(id);
      if (token === selectionToken) notifySettled(id);
      return;
    }
    const plan = pageTurnPlanFor(previousId, id);
    if (!plan) {
      applyPageState(id);
      if (token === selectionToken) notifySettled(id);
      return;
    }
    selectPageTab(id);
    pageTurnPlan = plan;
    workArea!.inert = true;
    pageTurnWatchdog = setTimeout(() => {
      if (token === selectionToken) finishPageTurn();
    }, PREPARE_WATCHDOG_MS);
    let animationStarted = false;
    try {
      let prepared: BookPreparedPageTurn | null | undefined = null;
      if (options.onPreparePageTurn) {
        const rect = workArea!.getBoundingClientRect();
        try {
          prepared = await options.onPreparePageTurn({
            plan,
            rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
            token,
          });
        } catch {
          prepared = null;
        }
      }
      if (token !== selectionToken) return;
      if (prepared?.cancelAnimation) {
        finishPageTurn();
        return;
      }
      animationStarted = await runPageTurn(plan, prepared, token);
    } catch {
      if (token === selectionToken) finishPageTurn();
    } finally {
      if (
        token === selectionToken &&
        !animationStarted &&
        (workArea!.inert || pageTurnPlan !== undefined || pageTurn !== undefined)
      ) {
        finishPageTurn();
      }
    }
  }

  function setRailVisible(visible: boolean): void {
    if (capabilityRail) capabilityRail.hidden = !visible;
    workspace!.classList.toggle("is-rail-hidden", !visible);
  }

  const onCatalogClick = (): void => {
    options.onReturnToCatalog?.();
    if (activePage !== homePageId) void selectPage(homePageId, true);
  };
  const onTabClick = (event: MouseEvent): void => {
    const tab = (event.target as Element | null)?.closest<HTMLElement>("[data-page]");
    if (!tab?.dataset.page) return;
    if (tab.dataset.page !== activePage) void selectPage(tab.dataset.page, true);
    tab.focus({ preventScroll: true });
  };
  const onTabKeydown = (event: KeyboardEvent): void => {
    const tabs = Array.from(capabilityTabs!.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement,
    );
    const index = tabs.indexOf(event.target as HTMLElement);
    if (index < 0 || !tabs.length) return;
    const nextMap: Record<string, number> = {
      ArrowDown: (index + 1) % tabs.length,
      ArrowUp: (index - 1 + tabs.length) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    };
    const next = nextMap[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const targetPage = tabs[next]?.dataset.page;
    if (targetPage && targetPage !== activePage) void selectPage(targetPage, true);
    tabs[next]?.focus();
  };
  const onPanelClick = (event: MouseEvent): void => {
    const button = (event.target as Element | null)?.closest<HTMLElement>("[data-goto-page]");
    if (!button?.dataset.gotoPage) return;
    void selectPage(button.dataset.gotoPage, true);
  };
  function syncRailScrollEdges(): void {
    if (!capabilityRail || !capabilityTabs) return;
    const maxScroll = Math.max(0, capabilityTabs.scrollHeight - capabilityTabs.clientHeight);
    const hasTop = maxScroll > 1 && capabilityTabs.scrollTop > 1;
    const hasBottom = maxScroll > 1 && capabilityTabs.scrollTop < maxScroll - 1;
    capabilityRail.dataset.scrollTop = hasTop ? "true" : "false";
    capabilityRail.dataset.scrollBottom = hasBottom ? "true" : "false";
  }

  const onResize = (): void => {
    if (pageTurn || pageTurnPlan) finishPageTurn({ invalidate: true });
    syncRailScrollEdges();
  };
  const onFinish = (): void => {
    if (pageTurn || pageTurnPlan) finishPageTurn();
  };
  const onVisibility = (): void => {
    if (document.hidden && (pageTurn || pageTurnPlan)) finishPageTurn();
  };

  buildNavigation();
  applyPageState(activePage);
  syncRailScrollEdges();

  const railObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => syncRailScrollEdges())
      : null;
  railObserver?.observe(capabilityTabs);

  catalogReturn?.addEventListener("click", onCatalogClick);
  capabilityTabs.addEventListener("click", onTabClick);
  capabilityTabs.addEventListener("keydown", onTabKeydown);
  capabilityTabs.addEventListener("scroll", syncRailScrollEdges, { passive: true });
  capabilityPanels.addEventListener("click", onPanelClick);
  const unsubscribeMotion = motion.subscribe(() => {
    if (pageTurn || pageTurnPlan) finishPageTurn();
  });
  window.addEventListener("resize", onResize);
  window.addEventListener("pageshow", onFinish);
  window.addEventListener("pagehide", onFinish);
  document.addEventListener("visibilitychange", onVisibility);

  return {
    selectPage,
    finishPageTurn,
    setRailVisible,
    activePage: () => activePage,
    displayedPage: () => displayedPage,
    destroy() {
      selectionToken += 1;
      endPageTurn(true);
      railObserver?.disconnect();
      catalogReturn?.removeEventListener("click", onCatalogClick);
      capabilityTabs.removeEventListener("click", onTabClick);
      capabilityTabs.removeEventListener("keydown", onTabKeydown);
      capabilityTabs.removeEventListener("scroll", syncRailScrollEdges);
      capabilityPanels.removeEventListener("click", onPanelClick);
      unsubscribeMotion();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pageshow", onFinish);
      window.removeEventListener("pagehide", onFinish);
      document.removeEventListener("visibilitychange", onVisibility);
    },
  };
}

/**
 * Pages a turn passes through. Cross-bookmark jumps turn every page between source and target
 * up to `MAX_PAGE_TURN_SHEETS` (evenly sampling intermediate pages beyond that guardrail to
 * keep frame rate smooth); direct jumps to or from the home catalog turn a single sheet.
 */
export function planPageTurn(
  pageIds: readonly string[],
  previousId: string,
  id: string,
  homePageId: string,
): BookPageTurnPlan | null {
  const previousIndex = pageIds.indexOf(previousId);
  const nextIndex = pageIds.indexOf(id);
  if (previousIndex < 0 || nextIndex < 0 || previousIndex === nextIndex) return null;
  const forward = nextIndex > previousIndex;
  if (previousId === homePageId || id === homePageId) {
    return { ids: [previousId, id], targetId: id, forward };
  }
  const raw = forward
    ? pageIds.slice(previousIndex, nextIndex + 1)
    : pageIds.slice(nextIndex, previousIndex + 1).reverse();
  if (raw.length - 1 <= MAX_PAGE_TURN_SHEETS) {
    return { ids: raw, targetId: id, forward };
  }
  const sampled: string[] = [raw[0]!];
  const lastIdx = raw.length - 1;
  for (let step = 1; step < MAX_PAGE_TURN_SHEETS; step += 1) {
    sampled.push(raw[Math.round((step * lastIdx) / MAX_PAGE_TURN_SHEETS)]!);
  }
  sampled.push(raw[lastIdx]!);
  return { ids: sampled, targetId: id, forward };
}
