import "./i18n.js";
import { createRoot } from "react-dom/client";
import { VORTEX_BRIDGE_GLOBAL, type ShellHostBridge } from "@hikoo-core/ai-law-contracts";
import { createShellUiBridge, PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import { BookShellApp } from "./BookShellApp.js";

const rawBridge =
  ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
    | ShellHostBridge
    | undefined) ?? null;

const uiBridge = createShellUiBridge(rawBridge);

// Main-thread stalls in this page are the first sign of a freeze; the shell copies console
// warnings into its log, so a per-minute summary leaves evidence without flooding it.
if (typeof PerformanceObserver === "function" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
  let count = 0;
  let total = 0;
  let longest = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      count += 1;
      total += entry.duration;
      longest = Math.max(longest, entry.duration);
    }
  }).observe({ type: "longtask", buffered: false });
  setInterval(() => {
    if (longest >= 200 || total >= 1_000) {
      console.warn(`[shell] long tasks in the last minute: ${count}, ${Math.round(total)} ms total, longest ${Math.round(longest)} ms`);
    }
    count = 0;
    total = 0;
    longest = 0;
  }, 60_000);
}

let rootEl = document.getElementById("hikoo-react-root");
if (!rootEl) {
  rootEl = document.createElement("div");
  rootEl.id = "hikoo-react-root";
  rootEl.hidden = true;
  document.body.append(rootEl);
}

createRoot(rootEl).render(
  <UiBridgeProvider bridge={uiBridge}>
    <PaperToastProvider>
      <BookShellApp views={rawBridge?.views ?? null} />
    </PaperToastProvider>
  </UiBridgeProvider>,
);
