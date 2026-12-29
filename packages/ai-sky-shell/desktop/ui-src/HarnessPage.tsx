import { useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  MarketPanel,
  HarnessManagerPanel,
  PaperTabs,
  StandaloneSettingsPanel,
  useUiBridge,
  useUiEvent,
  useUiLocale,
  type HostSurface,
  type PaperTabItem,
} from "@hikoo-core/ai-weaver-ui/react";

import type { PluginInventory } from "./types.js";

export interface HarnessPageProps {
  surface: HostSurface;
  active?: boolean;
  onChanged?: () => void;
}

export function HarnessPage({ surface, active = true, onChanged }: HarnessPageProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const [activeTab, setActiveTab] = useState("installed");
  const [refreshKey, setRefreshKey] = useState(0);

  useUiEvent("shell.plugins.changed", () => {
    setRefreshKey(n => n + 1);
    onChanged?.();
  });

  const tabs: PaperTabItem[] = [
    {
      id: "installed",
      label: tr("sky.harness.tabInstalled", "已登记安装"),
      content: (
        <HarnessManagerPanel
          active={active && activeTab === "installed"}
          onChanged={onChanged}
          onOpenMarket={() => setActiveTab("market")}
          refreshKey={refreshKey}
        />
      ),
    },
    {
      id: "market",
      label: tr("sky.harness.tabMarket", "市场"),
      content: (
        <MarketPanel
          bookmark="harness"
          active={active && activeTab === "market"}
          onBack={() => setActiveTab("installed")}
          onViewLocal={() => {
            setActiveTab("installed");
            setRefreshKey(n => n + 1);
          }}
          onUninstallLocal={async target => {
            if (!bridge || target.kind !== "plugin") return;
            await bridge.invoke("market.plugin.uninstall", {
              pluginId: target.id,
              expectedType: "harness_adapter",
            });
            setRefreshKey(n => n + 1);
            onChanged?.();
          }}
          onInstalled={async result => {
          const release = result.target.pluginRelease;
          const inventory = await bridge?.invoke<PluginInventory>("throne.plugins.inventory");
          const installed = inventory?.plugins.find(p => p.id === release?.pluginId && p.source !== "available");
          const isLocalBundled = result.target.commit === "local";
          const versionMismatch = isLocalBundled
            ? Boolean(installed?.activeVersion && release?.version && installed.activeVersion !== release.version)
            : installed?.activeVersion !== release?.version;
          const remoteMismatch = !isLocalBundled && (installed?.activeTarget !== release?.target || installed?.activeSha256 !== release?.archiveSha256);
          if (!release || !installed || versionMismatch || remoteMismatch) {
            throw new Error(tr("sky.harness.adapterReceiptMismatch", "宿主活动适配器与采用回执不符。"));
          }
          setRefreshKey(n => n + 1);
          onChanged?.();
        }}/>
      ),
    },
    {
      id: "settings",
      label: tr("sky.harness.tabSettings", "设置"),
      align: "end",
      standaloneOnly: true,
      content: <StandaloneSettingsPanel />,
    },
  ];

  return (
    <PaperTabs
      className="hikoo-page-tabs"
      surface={surface}
      tabs={tabs}
      activeId={activeTab}
      onChange={setActiveTab}
      ariaLabel={tr("sky.harness.tabsAria", "本机 AI 引擎分区")}
    />
  );
}
