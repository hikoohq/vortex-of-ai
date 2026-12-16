import "./i18n.js";
import { useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { VORTEX_BRIDGE_GLOBAL, type ShellHostBridge } from "@hikoo-core/ai-law-contracts";
import { theme } from "@hikoo-core/ai-weaver-ui";
import {
  createShellUiBridge,
  PaperToastProvider,
  UiBridgeProvider,
  useUiBridge,
  useUiEvent,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";
import { TerminalDock } from "./TerminalDock.js";

const subscribeTheme = (onChange: () => void) => theme.subscribe(() => onChange());
const getResolvedTheme = () => theme.mode();

function TerminalDrawerOverlayApp() {
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const resolvedTheme = useSyncExternalStore(subscribeTheme, getResolvedTheme, getResolvedTheme);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{ terminalOpen?: boolean }>("shell.overlay.state", {})
      .then((res) => {
        if (alive && typeof res?.terminalOpen === "boolean") {
          setOpen(res.terminalOpen);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  useUiEvent<{ terminalOpen?: boolean }>("shell.overlay.state", (payload) => {
    if (typeof payload?.terminalOpen === "boolean") {
      setOpen(payload.terminalOpen);
    }
  });

  return (
    <TerminalDock
      mode="overlay"
      resolvedTheme={resolvedTheme}
      controlledOpen={open}
      onRequestClose={() => {
        void bridge?.invoke("shell.overlay.setTerminal", { open: false, source: "button" }).catch(() => undefined);
      }}
    />
  );
}

const rawBridge =
  ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
    | ShellHostBridge
    | undefined) ?? null;

const uiBridge = createShellUiBridge(rawBridge);
const rootEl = document.getElementById("hikoo-terminal-root");
if (rootEl) {
  createRoot(rootEl).render(
    <UiBridgeProvider bridge={uiBridge}>
      <PaperToastProvider>
        <TerminalDrawerOverlayApp />
      </PaperToastProvider>
    </UiBridgeProvider>,
  );
}
