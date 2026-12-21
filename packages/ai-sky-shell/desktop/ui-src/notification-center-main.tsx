import "./i18n.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { VORTEX_BRIDGE_GLOBAL, type ShellHostBridge } from "@hikoo-core/ai-law-contracts";
import {
  createShellUiBridge,
  NotificationCenterPanel,
  PaperToastProvider,
  UiBridgeProvider,
  useOverlayFocusAndEscape,
  useUiBridge,
  useUiEvent,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";

function NotificationCenterOverlayApp() {
  const bridge = useUiBridge();
  const { preferences } = useUiPreferences();
  const [visible, setVisible] = useState(true);
  const surfaceRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
  }, [preferences.locale]);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{ notificationOpen?: boolean }>("shell.overlay.state", {})
      .then((res) => {
        if (alive && typeof res?.notificationOpen === "boolean") {
          setVisible(res.notificationOpen);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  useUiEvent<{ notificationOpen?: boolean }>("shell.overlay.state", (payload) => {
    if (typeof payload?.notificationOpen === "boolean") {
      setVisible(payload.notificationOpen);
    }
  });

  const handleClose = useCallback(() => {
    if (!bridge) return;
    void bridge.invoke("shell.overlay.setNotification", { open: false }).catch(() => undefined);
  }, [bridge]);

  useOverlayFocusAndEscape({
    open: visible,
    containerRef: surfaceRef,
    autoFocus: true,
    onRequestClose: handleClose,
  });

  return (
    <div ref={surfaceRef} tabIndex={-1} className="sky-nc-overlay-surface" data-visible={visible ? "true" : "false"}>
      <NotificationCenterPanel visible={visible} onClose={handleClose} />
    </div>
  );
}

const rawBridge =
  ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
    | ShellHostBridge
    | undefined) ?? null;

const uiBridge = createShellUiBridge(rawBridge);
const rootEl = document.getElementById("hikoo-notification-root");
if (rootEl) {
  createRoot(rootEl).render(
    <UiBridgeProvider bridge={uiBridge}>
      <PaperToastProvider>
        <NotificationCenterOverlayApp />
      </PaperToastProvider>
    </UiBridgeProvider>,
  );
}
