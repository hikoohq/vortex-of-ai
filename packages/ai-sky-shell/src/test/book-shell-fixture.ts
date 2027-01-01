import { type FakeDocument, type FakeElement, domFixture } from "@hikoo-core/ai-weaver-ui/testing/dom";

export const withFakeDom = domFixture({ globals: { getComputedStyle: (el: FakeElement) => el.style, CSS: { escape: (s: string) => s, supports: () => false } } });
export function bookShell(document: FakeDocument, pages: readonly string[]) {
  function add(parent: FakeElement, id: string, tag = "div", cls = id) {
    const el = Object.assign(document.createElement(tag), { className: cls });
    if (id) el.id = id;
    return parent.appendChild(el);
  }
  const workspace = add(document.body, "workspace"), utilityBar = add(workspace, "sky-utility-bar");
  const quotaSlot = add(utilityBar, "sky-quota-forecast-slot", "span"), catalogReturn = add(utilityBar, "catalog-return", "button");
  catalogReturn.setAttribute("hidden", "");
  const area = add(add(workspace, "sky-content-stage"), "work-area", "main");
  add(add(area, "panel-catalog", "section"), "catalog-content");
  const panels = add(area, "capability-panels"), rail = add(workspace, "capability-rail", "nav"), tabs = add(rail, "capability-tabs");
  add(rail, "capability-rail-footer");
  const tabsByPage = new Map<string, FakeElement>(), panelsByPage = new Map<string, FakeElement>();
  for (const id of pages) {
    const tab = add(tabs, "tab-" + id, "button"), panel = add(panels, "panel-" + id, "section", "capability-page");
    for (const [key, value] of Object.entries({ "data-page": id, "data-page-id": id, role: "tab", "aria-controls": panel.id, "aria-selected": "false" })) tab.setAttribute(key, value);
    tabsByPage.set(id, tab); panelsByPage.set(id, panel);
    if (["settings", "feedback", "evaluation", "cli-workbench"].includes(id)) add(panel, (id === "evaluation" ? "evaluation-coming-soon" : id) + "-content");
    else {
      add(panel, "", "div", "hikoo-embed-stale-slot").setAttribute("data-embedded-stale", id);
      add(panel, "", "div", "book-embedded-page-body").setAttribute("data-embedded-host", id);
    }
  }
  return { utilityBar, quotaSlot, catalogReturn, tabsByPage, panelsByPage, clickCatalogReturn: () => catalogReturn.click() };
}
