import { useCallback, useEffect, useState } from "react";
import {
  AvatarBadge,
  IdentitySelect,
  PageSection,
  PaperSelect,
  PaperTabs,
  PaperToastProvider,
  usePaperToast,
  type HostSurface,
  type IdentityOption,
  type PaperTabItem,
  type TabDissolveMode,
} from "../../src/react/index.js";
import { ALL_DATASETS } from "./data-more.js";
import { TAB_ICONS } from "./icons.js";
import { IdentityWorkbenchShowcase } from "./IdentityWorkbenchShowcase.js";
import { MotionShowcase } from "./MotionShowcase.js";
import { SETTINGS_MESSAGE, applySettings, useT, type FrameStart, type GallerySettings } from "./settings.js";
import { V22Showcase } from "./V22Showcase.js";
import { Workbench } from "./Workbench.js";

const STANDALONE_ONLY = new Set(["harness"]);

const SAMPLE_IDENTITIES: readonly IdentityOption[] = [
  {
    id: "secretary-qingluan",
    name: "青鸾秘书",
    userTags: ["秘书", "日常助理", "晨报", "渠道同步"],
    harness: "Codex",
    model: "gpt-5",
    gateway: "主网关",
  },
  {
    id: "historian-sima",
    name: "司马忆庭",
    userTags: ["忆庭", "知识沉淀", "三层纪要", "复盘"],
    harness: "Claude Code",
    model: "claude-sonnet-4",
  },
  {
    id: "arch-neon",
    name: "Neon 架构师",
    userTags: ["研发", "架构", "契约", "TypeScript"],
    harness: "Codex",
    model: "gpt-5-codex",
    gateway: "企业组",
  },
  {
    id: "ux-atelier",
    name: "纸墨体验官",
    userTags: ["设计", "评审", "2.1 IA", "视觉走查"],
    harness: "OpenCode",
    model: "gemini-2.5-pro",
  },
];

function SettingsSample({
  tabTransition,
  onTabTransitionChange,
}: {
  tabTransition: TabDissolveMode;
  onTabTransitionChange: (mode: TabDissolveMode) => void;
}) {
  const t = useT();
  const [density, setDensity] = useState<string[]>(["compact"]);
  const [channels, setChannels] = useState<string[]>(["desktop", "mail"]);
  const [identityId, setIdentityId] = useState("historian-sima");
  return (
    <div className="paper-scroll-body gallery-settings">
      <div className="sp-page">
        <PageSection title={t(["设置（仅独立窗口）", "Settings (standalone only)"])} index={1}>
          <p className="gallery-note">
            {t([
              "右区 Tab 声明了 standaloneOnly：嵌入主应用时自动隐藏；若当前正停在这里，会安全回落到左区首个 Tab。",
              "Right-zone tabs declare standaloneOnly: they hide when embedded in the main app, and an active one falls back to the first left tab.",
            ])}
          </p>
          <div className="gallery-settings-row">
            <PaperSelect
              label={t(["密度", "Density"])}
              allowEmpty={false}
              options={[
                { value: "compact", label: t(["紧凑", "Compact"]) },
                { value: "comfortable", label: t(["舒适", "Comfortable"]) },
              ]}
              values={density}
              onChange={setDensity}
            />
            <PaperSelect
              label={t(["页内 Tab 动效", "Tab dissolve"])}
              allowEmpty={false}
              options={[
                { value: "partition", label: t(["分区溶解", "Partition"]) },
                { value: "focusEdge", label: t(["焦边溶解", "Focus edge"]) },
                { value: "none", label: t(["无动效", "None"]) },
              ]}
              values={[tabTransition]}
              onChange={(vals) => onTabTransitionChange((vals[0] as TabDissolveMode) ?? "partition")}
            />
            <PaperSelect
              label={t(["通知渠道", "Notify via"])}
              multiple
              options={[
                { value: "desktop", label: t(["桌面通知", "Desktop"]) },
                { value: "mail", label: t(["邮件", "Email"]) },
                { value: "lark", label: t(["飞书", "Lark"]) },
                { value: "slack", label: "Slack" },
              ]}
              values={channels}
              onChange={setChannels}
            />
          </div>
        </PageSection>
        <PageSection title={t(["身份与头像（2.1 公共组件）", "Identity & Avatar (2.1 Shared)"])} index={2}>
          <div className="gallery-settings-row" style={{ alignItems: "center", marginBottom: "12px" }}>
            <AvatarBadge name="青鸾秘书" size="s" tone="seal" status="ok" />
            <AvatarBadge name="司马忆庭" size="m" tone="gold" status="working" />
            <AvatarBadge name="Neon" size="l" tone="ink" status="waiting" />
            <AvatarBadge name="Fallback Test" src="https://invalid.invalid/missing.png" size="l" tone="seal" />
          </div>
          <div style={{ maxWidth: "26rem" }}>
            <IdentitySelect
              label={t(["工作区忆庭身份", "Workspace knowledge identity"])}
              options={SAMPLE_IDENTITIES}
              value={identityId}
              onChange={setIdentityId}
              preferredTags={["秘书", "忆庭"]}
              allowEmpty
            />
          </div>
        </PageSection>
      </div>
    </div>
  );
}

function GalleryFrameInner({ initial, start }: { initial: GallerySettings; start: FrameStart }) {
  const t = useT();
  const toast = usePaperToast();
  const [surface, setSurface] = useState<HostSurface>(initial.surface);
  const [active, setActive] = useState(start.tab ?? "gateway");
  const [tabTransition, setTabTransition] = useState<TabDissolveMode>("partition");

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; settings?: GallerySettings };
      if (data?.type !== SETTINGS_MESSAGE || !data.settings) return;
      applySettings(data.settings, true);
      setSurface(data.settings.surface);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const notify = useCallback(
    (text: string) => {
      toast.push({ tone: "ok", text });
    },
    [toast],
  );

  const startDatasetTabs: PaperTabItem[] = ALL_DATASETS
    .filter((dataset) => !STANDALONE_ONLY.has(dataset.id))
    .map((dataset) => ({
      id: dataset.id,
      label: t(dataset.tab),
      icon: TAB_ICONS[dataset.id],
      align: "start",
      standaloneOnly: false,
      content: <Workbench dataset={dataset} start={start} notify={notify} />,
    }));
  const endDatasetTabs: PaperTabItem[] = ALL_DATASETS
    .filter((dataset) => STANDALONE_ONLY.has(dataset.id))
    .map((dataset) => ({
      id: dataset.id,
      label: t(dataset.tab),
      icon: TAB_ICONS[dataset.id],
      align: "end",
      standaloneOnly: true,
      content: <Workbench dataset={dataset} start={start} notify={notify} />,
    }));

  const tabs: PaperTabItem[] = [
    ...startDatasetTabs,
    {
      id: "identity-workbench",
      label: t(["身份工作台 · 权限", "Identity Workbench"]),
      icon: TAB_ICONS.identity,
      align: "start",
      content: <IdentityWorkbenchShowcase surface={surface} notify={notify} />,
    },
    {
      id: "motion",
      label: t(["动效与交互", "Motion & Micro-UX"]),
      icon: TAB_ICONS.settings,
      align: "start",
      content: <MotionShowcase />,
    },
    {
      id: "v22",
      label: t(["2.2 控件与忆庭", "2.2 Controls & Knowledge"]),
      icon: TAB_ICONS.settings,
      align: "start",
      content: <V22Showcase notify={notify} />,
    },
    ...endDatasetTabs,
    {
      id: "settings",
      label: t(["设置", "Settings"]),
      icon: TAB_ICONS.settings,
      align: "end",
      standaloneOnly: true,
      content: (
        <SettingsSample
          tabTransition={tabTransition}
          onTabTransitionChange={setTabTransition}
        />
      ),
    },
  ];

  return (
    <main className="paper-page gallery-page" data-surface={surface}>
      <PaperTabs
        tabs={tabs}
        activeId={active}
        onChange={setActive}
        surface={surface}
        transition={tabTransition}
        ariaLabel={t(["示例应用", "Sample app"])}
      />
    </main>
  );
}

export function GalleryFrame({ initial, start }: { initial: GallerySettings; start: FrameStart }) {
  return (
    <PaperToastProvider>
      <GalleryFrameInner initial={initial} start={start} />
    </PaperToastProvider>
  );
}
