import type { CliWorkbenchLaunchIntent } from "@hikoo-core/ai-weaver-ui/terminal";
import type { ShellFocusPayload } from "./types.js";

type WorkbenchFocus = { terminalId: string } | { launch: Omit<CliWorkbenchLaunchIntent, "seq" | "allowAutoLaunch"> };

export function terminalOpenFocus(pageId: string, focus?: Omit<ShellFocusPayload, "pageId">): WorkbenchFocus | undefined {
  if (pageId !== "cli-workbench" || !focus) return;
  if (focus.itemId) return { terminalId: focus.itemId };
  const { cwd, selectedHarnessId, action } = focus;
  if (cwd || selectedHarnessId || action) return { launch: { cwd, harnessId: selectedHarnessId, action } };
}
