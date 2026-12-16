import "./i18n.js";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { VORTEX_BRIDGE_GLOBAL, type ShellHostBridge } from "@hikoo-core/ai-law-contracts";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  createShellUiBridge,
  EmptyState,
  PaperToastProvider,
  UiBridgeProvider,
  useUiLocale,
  useUiPreferences,
} from "@hikoo-core/ai-weaver-ui/react";
import { HarnessPage } from "./HarnessPage.js";

function HarnessStandaloneApp() {
  const { preferences } = useUiPreferences();
  const locale = useUiLocale();

  useEffect(() => {
    document.documentElement.lang = preferences.locale || "zh-CN";
    document.title = tr("sky.harness.windowTitle", "Harness · AI 工具");
  }, [preferences.locale, locale]);

  return (
    <main className="paper-page hikoo-standalone-harness">
      <HarnessPage surface="standalone" />
    </main>
  );
}

const rawBridge =
  ((window as unknown as Record<string, unknown>)[VORTEX_BRIDGE_GLOBAL] as
    | ShellHostBridge
    | undefined) ?? null;

const uiBridge = createShellUiBridge(rawBridge);
const container = document.getElementById("hikoo-harness-root");

if (container) {
  createRoot(container).render(
    <UiBridgeProvider
      bridge={uiBridge}
      fallback={
        <main className="paper-page hikoo-standalone-harness">
          <div className="hikoo-market-empty">
            <EmptyState
              center
              title={tr("sky.harness.disconnectedTitle", "未连接到宿主")}
              text={tr("sky.harness.disconnectedText", "请在 Hikoo 桌面壳中通过「Harness（AI 工具）」或 --open harness 启动。")}
            />
          </div>
        </main>
      }
    >
      <PaperToastProvider>
        <HarnessStandaloneApp />
      </PaperToastProvider>
    </UiBridgeProvider>,
  );
}
