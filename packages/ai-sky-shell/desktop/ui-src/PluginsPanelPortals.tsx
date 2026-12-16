import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { tr } from "@hikoo-core/ai-weaver-ui";
import { usePaperToast, useUiLocale } from "@hikoo-core/ai-weaver-ui/react";
import { PluginInstallDrawer } from "./PluginInstallDrawer.js";
import { PluginsView } from "./PluginsView.js";
import { PluginTrustDrawer } from "./PluginTrustDrawer.js";
import type { PluginInventory, ReleaseSignature } from "./types.js";
import { useDrawerHostInert } from "./useDrawerHostInert.js";

export interface PluginsTabContainerProps {
  drawerHost: HTMLElement | null;
  active: boolean;
  inventory: PluginInventory | null;
  inventoryError: string;
  hubError: string;
  onRefresh: () => void;
}

export function PluginsTabContainer({
  drawerHost,
  active,
  inventory,
  inventoryError,
  hubError,
  onRefresh,
}: PluginsTabContainerProps) {
  useUiLocale();
  const toast = usePaperToast();
  const [drawer, setDrawer] = useState<"none" | "install" | "trust">("none");
  const [trustPrefillId, setTrustPrefillId] = useState<string | undefined>(undefined);
  const [returnToInstall, setReturnToInstall] = useState(false);
  const [reverifySeq, setReverifySeq] = useState(0);
  const [resetSeq, setResetSeq] = useState(0);

  useEffect(() => {
    if (!active) {
      setDrawer("none");
      setTrustPrefillId(undefined);
      setReturnToInstall(false);
      setResetSeq((seq) => seq + 1);
    }
  }, [active]);

  useDrawerHostInert(drawerHost, drawer !== "none");

  const handleInstalled = useCallback(
    (sig: ReleaseSignature) => {
      setDrawer("none");
      setReturnToInstall(false);
      toast.push({
        id: "sky-plugins-action",
        tone: "ok",
        title: tr("sky.plugins.installedTitle", "已安装 {id} v{version}", {
          id: sig.pluginId,
          version: sig.version,
        }),
        text: tr(
          "sky.plugins.installedText",
          "签名校验通过并已热切换生效；若已打开该插件独立窗口，重开窗口后加载新版。",
        ),
      });
      onRefresh();
    },
    [onRefresh, toast],
  );

  return (
    <>
      <PluginsView
        inventory={inventory}
        inventoryError={inventoryError}
        hubError={hubError}
        onRefresh={onRefresh}
        onOpenInstall={() => {
          setReturnToInstall(false);
          setDrawer("install");
        }}
        onOpenTrust={(pluginId) => {
          setTrustPrefillId(pluginId);
          setReturnToInstall(false);
          setDrawer("trust");
        }}
      />

      {drawerHost &&
        createPortal(
          <>
            <PluginInstallDrawer
              open={drawer === "install"}
              reverifySeq={reverifySeq}
              resetSeq={resetSeq}
              onClose={() => {
                setDrawer("none");
                setReturnToInstall(false);
              }}
              onRequestTrust={(id) => {
                setTrustPrefillId(id);
                setReturnToInstall(true);
                setDrawer("trust");
              }}
              onInstalled={handleInstalled}
            />
            <PluginTrustDrawer
              open={drawer === "trust"}
              inventory={inventory}
              initialPluginId={trustPrefillId}
              returnToInstall={returnToInstall}
              onClose={() => {
                if (returnToInstall) {
                  setReturnToInstall(false);
                  setDrawer("install");
                } else {
                  setDrawer("none");
                }
                setTrustPrefillId(undefined);
              }}
              onChanged={(trustedId) => {
                onRefresh();
                if (returnToInstall && trustedId) {
                  setReturnToInstall(false);
                  setTrustPrefillId(undefined);
                  setDrawer("install");
                  setReverifySeq((seq) => seq + 1);
                }
              }}
            />
          </>,
          drawerHost,
        )}
    </>
  );
}
