import type * as Electron from "electron";
import type { UiPreferences } from "@hikoo-core/ai-law-contracts";

const copyLabel = { "zh-CN": "复制", en: "Copy" };
const copyLinkLabel = { "zh-CN": "复制链接", en: "Copy Link" };
const editingCommands = [
  { action: "undo", flag: "canUndo", label: { "zh-CN": "撤销", en: "Undo" } },
  { action: "redo", flag: "canRedo", label: { "zh-CN": "重做", en: "Redo" } },
  { action: "cut", flag: "canCut", label: { "zh-CN": "剪切", en: "Cut" } },
  { action: "copy", flag: "canCopy", label: copyLabel },
  { action: "paste", flag: "canPaste", label: { "zh-CN": "粘贴", en: "Paste" } },
  { action: "selectAll", flag: "canSelectAll", label: { "zh-CN": "全选", en: "Select All" } },
] as const;
const linkProtocols = new Set(["http:", "https:", "mailto:"]);

function isCopyableLink(value: string): boolean {
  return URL.canParse(value) && linkProtocols.has(new URL(value).protocol);
}

export function bindContextMenu(
  contents: Electron.WebContents,
  window: Electron.BrowserWindow,
  { Menu, clipboard }: Pick<typeof Electron, "Menu" | "clipboard">,
  getLocale: () => UiPreferences["locale"],
): void {
  const edit = (action: typeof editingCommands[number]["action"]) => () => {
    if (!contents.isDestroyed()) contents[action]();
  };
  contents.on("context-menu", (event, { isEditable, selectionText, linkURL, editFlags }) => {
    if (event.defaultPrevented || window.isDestroyed()) return;
    const locale = getLocale().startsWith("zh") ? "zh-CN" : "en";
    const items: Electron.MenuItemConstructorOptions[] = isEditable
      ? editingCommands.map(({ action, flag, label }) => ({ label: label[locale], enabled: editFlags[flag], click: edit(action) }))
      : selectionText ? [{ label: copyLabel[locale], click: edit("copy") }] : [];
    if (isCopyableLink(linkURL)) {
      if (items.length) items.push({ type: "separator" });
      items.push({ label: copyLinkLabel[locale], click: () => clipboard.writeText(linkURL) });
    }
    if (items.some(item => item.type !== "separator" && item.enabled !== false)) {
      Menu.buildFromTemplate(items).popup({ window });
    }
  });
}
