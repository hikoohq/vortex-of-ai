import { useMemo, useState } from "react";
import { tr, type NoticeTone, type StatusTone } from "@hikoo-core/ai-weaver-ui";
import {
  AvatarBadge,
  Button,
  ConfigSectionCard,
  ConfirmDialog,
  DetailBar,
  EMPTY_FILTER_STATE,
  EmptyState,
  FilterBar,
  formatVortexError,
  ListDetailLayout,
  Notice,
  PropList,
  SaveBoundaryPill,
  StatusBadge,
  WorkbenchList,
  useCardDensity,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type FilterField,
  type FilterSortOption,
  type FilterState,
  type ListDetailMode,
  type WorkbenchCardProps,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  SHELL_SLOTS,
  hasPluginIssue,
  isChannelPlugin,
  pluginDisplayName,
  shortSha,
  type PluginInventory,
  type PluginInventoryItem,
  type PluginVersionRecord,
} from "./types.js";

export interface PluginsViewProps {
  inventory: PluginInventory | null;
  inventoryError: string;
  hubError: string;
  onRefresh: () => void;
  onOpenInstall: () => void;
  onOpenTrust: (pluginId?: string) => void;
  notice: { tone: NoticeTone; title?: string; text: string } | null;
  onNotice: (next: { tone: NoticeTone; title?: string; text: string } | null) => void;
}

interface RollbackTarget {
  item: PluginInventoryItem;
  version: PluginVersionRecord;
  isDowngrade: boolean;
}

const REFRESH_ICON = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
    <path d="M17.3 2.9v3.8h-3.8" />
  </svg>
);

function lifecycleMeta(state: PluginInventoryItem["state"]): { tone: StatusTone; label: string } {
  switch (state) {
    case "running": return { tone: "ok", label: tr("sky.plugins.stateRunning", "运行中") };
    case "starting": return { tone: "waiting", label: tr("sky.plugins.stateStarting", "启动中") };
    case "stopped": return { tone: "idle", label: tr("sky.plugins.stateStopped", "已停止") };
    case "disabled": return { tone: "idle", label: tr("sky.plugins.stateDisabled", "已停用") };
    case "load-error": return { tone: "error", label: tr("sky.plugins.stateLoadError", "加载失败") };
    case "error": return { tone: "error", label: tr("sky.plugins.stateError", "运行异常") };
    case "available": return { tone: "idle", label: tr("sky.plugins.stateAvailable", "未安装") };
    default: return { tone: "idle", label: tr("sky.plugins.stateReady", "已就绪") };
  }
}

function isDisabledPlugin(item: PluginInventoryItem): boolean {
  return item.source !== "available" && (item.state === "disabled" || item.enabled === false);
}

function isManageablePlugin(item: PluginInventoryItem): boolean {
  return item.source === "installed" && item.id !== "vortex.core" && item.id !== "vortex.chase";
}

function pluginDescription(item: PluginInventoryItem): string | undefined {
  if (item.description) return item.description;
  if (item.source !== "available") return undefined;
  const specific = tr(`sky.plugins.availableDesc.${item.id}`, "");
  if (specific) return specific;
  if (isChannelPlugin(item)) {
    return tr(
      "sky.plugins.availableChannelDesc",
      "随应用内置的官方外部渠道插件，按需安装。安装后到「秘书 → 外部渠道」完成连接即可使用。",
    );
  }
  return undefined;
}

function signatureLabel(item: PluginInventoryItem): string {
  switch (item.signatureStatus) {
    case "bundled": return tr("sky.plugins.sigBundled", "随壳内置");
    case "verified":
      return item.publisher === "official"
        ? tr("sky.plugins.sigOfficial", "官方已验签")
        : tr("sky.plugins.sigTrusted", "第三方已验签");
    case "untrusted-key": return tr("sky.plugins.sigUntrusted", "公钥未信任");
    case "invalid": return tr("sky.plugins.sigInvalid", "验签异常");
    default: return tr("sky.plugins.sigUnrecorded", "未记录签名");
  }
}

function pluginCategory(item: PluginInventoryItem): "adapter" | "channel" | "plugin" {
  if (item.kind === "harness-adapter") return "adapter";
  if (isChannelPlugin(item)) return "channel";
  return "plugin";
}

function categoryLabel(cat: "adapter" | "channel" | "plugin"): string {
  if (cat === "adapter") return tr("sky.plugins.catAdapter", "Harness 适配器");
  if (cat === "channel") return tr("sky.plugins.catChannel", "外部渠道");
  return tr("sky.plugins.catPlugin", "功能插件");
}

function pluginAvatarTone(item: PluginInventoryItem): "gold" | "seal" | "ink" {
  if (hasPluginIssue(item)) return "seal";
  if (item.kind === "harness-adapter") return "gold";
  return "ink";
}

export function PluginsView({
  inventory,
  inventoryError,
  hubError,
  onRefresh,
  onOpenInstall,
  onOpenTrust,
  notice,
  onNotice,
}: PluginsViewProps) {
  const bridge = useUiBridge();
  const locale = useUiLocale();
  const tier = useViewportTier();

  const [mode, setMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterState>(() => ({ ...EMPTY_FILTER_STATE, sort: "issue" }));
  const [pendingSwitch, setPendingSwitch] = useState<RollbackTarget | null>(null);
  const [switching, setSwitching] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [openingStandalone, setOpeningStandalone] = useState(false);
  const [pendingUninstall, setPendingUninstall] = useState<PluginInventoryItem | null>(null);
  const [uninstalling, setUninstalling] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);

  const view: ListDetailMode = tier === "mobile" ? mobileView : mode;
  const { density, setDensity } = useCardDensity(view);
  const plugins = inventory?.plugins ?? [];

  const filterFields = useMemo<FilterField[]>(() => {
    const cats = new Map<string, number>();
    const sigs = new Map<string, number>();
    let issues = 0;
    let disabledCount = 0;
    let availableCount = 0;
    for (const item of plugins) {
      const cat = pluginCategory(item);
      cats.set(cat, (cats.get(cat) ?? 0) + 1);
      sigs.set(item.signatureStatus, (sigs.get(item.signatureStatus) ?? 0) + 1);
      if (hasPluginIssue(item)) issues += 1;
      if (isDisabledPlugin(item)) disabledCount += 1;
      if (item.source === "available") availableCount += 1;
    }
    const catOptions = [
      { value: "plugin", label: tr("sky.plugins.filterPlugin", "插件"), count: cats.get("plugin") ?? 0 },
      { value: "adapter", label: tr("sky.plugins.filterAdapter", "适配器"), count: cats.get("adapter") ?? 0 },
      { value: "channel", label: tr("sky.plugins.filterChannel", "渠道"), count: cats.get("channel") ?? 0 },
      { value: "available", label: tr("sky.plugins.filterAvailable", "未安装"), count: availableCount },
      { value: "disabled", label: tr("sky.plugins.filterDisabled", "已停用"), count: disabledCount },
      { value: "error", label: tr("sky.plugins.filterIssues", "异常"), count: issues },
    ].filter((opt) => opt.count > 0);
    const sigOptions = [
      { value: "verified", label: tr("sky.plugins.filterVerified", "已验签"), count: sigs.get("verified") ?? 0 },
      { value: "bundled", label: tr("sky.plugins.filterBundled", "内置"), count: sigs.get("bundled") ?? 0 },
      { value: "untrusted-key", label: tr("sky.plugins.filterUntrusted", "公钥未信任"), count: sigs.get("untrusted-key") ?? 0 },
      { value: "invalid", label: tr("sky.plugins.filterInvalid", "验签异常"), count: sigs.get("invalid") ?? 0 },
      { value: "unrecorded", label: tr("sky.plugins.filterUnrecorded", "未记录"), count: sigs.get("unrecorded") ?? 0 },
    ].filter((opt) => opt.count > 0);
    const fields: FilterField[] = [];
    if (catOptions.length) fields.push({ id: "kind", label: tr("sky.plugins.filterKind", "类型"), quick: true, options: catOptions });
    if (sigOptions.length) fields.push({ id: "sig", label: tr("sky.plugins.filterSig", "验签"), options: sigOptions });
    return fields;
  }, [plugins, locale]);

  const sortOptions = useMemo<FilterSortOption[]>(
    () => [
      { value: "issue", label: tr("sky.plugins.sortIssue", "异常优先") },
      { value: "name", label: tr("sky.plugins.sortName", "名称 A–Z") },
      { value: "versions", label: tr("sky.plugins.sortVersions", "版本数") },
    ],
    [locale],
  );

  const visiblePlugins = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const kinds = filter.values.kind ?? [];
    const sigs = filter.values.sig ?? [];
    const list = plugins.filter((item) => {
      if (kinds.length > 0) {
        const cat = pluginCategory(item);
        const match = kinds.some((k) =>
          k === "error"
            ? hasPluginIssue(item)
            : k === "disabled"
              ? isDisabledPlugin(item)
              : k === "available"
                ? item.source === "available"
                : k === cat,
        );
        if (!match) return false;
      }
      if (sigs.length > 0 && !sigs.includes(item.signatureStatus)) return false;
      if (!q) return true;
      const name = pluginDisplayName(item).toLowerCase();
      return (
        item.id.toLowerCase().includes(q) ||
        item.name.toLowerCase().includes(q) ||
        name.includes(q) ||
        (pluginDescription(item) ?? "").toLowerCase().includes(q)
      );
    });
    const sort = filter.sort ?? "issue";
    return [...list].sort((a, b) => {
      if (sort === "versions") return b.versions.length - a.versions.length || a.id.localeCompare(b.id);
      if (sort === "name") return pluginDisplayName(a).localeCompare(pluginDisplayName(b));
      const issueDiff = Number(hasPluginIssue(b)) - Number(hasPluginIssue(a));
      return issueDiff || pluginDisplayName(a).localeCompare(pluginDisplayName(b));
    });
  }, [plugins, filter, locale]);

  const selected = useMemo(
    () => visiblePlugins.find((item) => item.id === selectedId) ?? visiblePlugins[0] ?? null,
    [visiblePlugins, selectedId],
  );

  const performSwitch = async (target: RollbackTarget) => {
    if (!bridge) return;
    const { item, version, isDowngrade } = target;
    setSwitching(true);
    try {
      await bridge.invoke("throne.plugins.rollback", {
        id: item.id,
        version: version.version,
        target: version.target,
      });
      setPendingSwitch(null);
      const name = pluginDisplayName(item);
      onNotice({
        tone: "ok",
        title: isDowngrade
          ? tr("sky.plugins.rolledBackTitle", "已回滚 {name} 至 v{version}", { name, version: version.version })
          : tr("sky.plugins.switchedTitle", "已切换 {name} 至 v{version}", { name, version: version.version }),
        text: tr("sky.plugins.switchedText", "后台实例已热替换生效；若已打开该插件独立窗口，重开窗口后将载入新版。"),
      });
      onRefresh();
    } catch (error) {
      setPendingSwitch(null);
      onNotice({
        tone: "error",
        title: tr("sky.plugins.switchFailed", "版本切换失败"),
        text: formatVortexError(error),
      });
    } finally {
      setSwitching(false);
    }
  };

  const performSetEnabled = async (item: PluginInventoryItem, enabled: boolean) => {
    if (!bridge || togglingId) return;
    setTogglingId(item.id);
    try {
      await bridge.invoke("throne.plugins.setEnabled", { id: item.id, enabled });
      const name = pluginDisplayName(item);
      onNotice({
        tone: "ok",
        title: enabled
          ? tr("sky.plugins.enabledTitle", "已启用 {name}", { name })
          : tr("sky.plugins.disabledTitle", "已停用 {name}", { name }),
        text: enabled
          ? tr("sky.plugins.enabledText", "插件已重新注册并可正常使用，书签与页面列表已同步刷新。")
          : tr("sky.plugins.disabledText", "后台进程已停止且不再占用资源；您的开放数据与配置保留不变，可随时重新启用。"),
      });
      onRefresh();
    } catch (error) {
      onNotice({
        tone: "error",
        title: enabled ? tr("sky.plugins.enableFailed", "启用插件失败") : tr("sky.plugins.disableFailed", "停用插件失败"),
        text: formatVortexError(error),
      });
    } finally {
      setTogglingId(null);
    }
  };

  const performUninstall = async (item: PluginInventoryItem) => {
    if (!bridge || uninstalling) return;
    setUninstalling(true);
    try {
      await bridge.invoke("throne.plugins.uninstall", { id: item.id });
      const name = pluginDisplayName(item);
      setPendingUninstall(null);
      if (selectedId === item.id) setSelectedId(null);
      onNotice({
        tone: "ok",
        title: tr("sky.plugins.uninstalledTitle", "已卸载 {name}", { name }),
        text: tr("sky.plugins.uninstalledText", "已停止后台进程并移出安装记录；~/.hikoo 中的开放数据、文档与配置均已完整保留，随时可重新安装。"),
      });
      onRefresh();
    } catch (error) {
      setPendingUninstall(null);
      onNotice({
        tone: "error",
        title: tr("sky.plugins.uninstallFailed", "卸载插件失败"),
        text: formatVortexError(error),
      });
    } finally {
      setUninstalling(false);
    }
  };

  const performInstallBundled = async (item: PluginInventoryItem) => {
    if (!bridge || installingId) return;
    setInstallingId(item.id);
    try {
      await bridge.invoke("throne.plugins.installBundled", { id: item.id });
      onNotice({
        tone: "ok",
        title: tr("sky.plugins.installedTitle", "已安装 {id} v{version}", { id: pluginDisplayName(item), version: item.activeVersion ?? "" }),
        text: tr("sky.plugins.installedBundledText", "签名校验通过。到「秘书 → 外部渠道」完成连接后即可使用。"),
      });
      onRefresh();
    } catch (error) {
      onNotice({ tone: "error", title: tr("sky.plugins.installFailed", "安装插件失败"), text: formatVortexError(error) });
    } finally {
      setInstallingId(null);
    }
  };

  const openCard = (item: PluginInventoryItem) => {
    setSelectedId(item.id);
    if (tier === "mobile") setMobileView("detail");
    else if (mode === "list") setMode("split");
  };

  const handleOpenStandalone = async (target: string) => {
    if (!bridge || openingStandalone) return;
    setOpeningStandalone(true);
    try {
      await bridge.invoke("shell.openTool", { pluginId: target });
    } catch (error) {
      onNotice({
        tone: "error",
        title: tr("sky.plugins.openWindowFailed", "打开独立窗口失败"),
        text: formatVortexError(error),
      });
    } finally {
      setOpeningStandalone(false);
    }
  };

  const toCard = (item: PluginInventoryItem): WorkbenchCardProps => {
    const displayName = pluginDisplayName(item);
    const life = lifecycleMeta(item.state);
    const cat = pluginCategory(item);
    return {
      leading: <AvatarBadge name={displayName} size="s" tone={pluginAvatarTone(item)} />,
      title: displayName,
      meta: `${item.activeVersion ? `v${item.activeVersion}` : "—"} · ${item.id}`,
      status: life,
      summary: item.error || pluginDescription(item),
      tags: [categoryLabel(cat), signatureLabel(item)],
      metrics: [
        {
          label: tr("sky.plugins.metricVersions", "版本数"),
          value: item.source !== "installed" && item.versions.length === 0 ? "—" : item.versions.length,
        },
        {
          label: tr("sky.plugins.metricSource", "来源"),
          value: item.source === "installed" ? tr("sky.plugins.sourceInstalled", "已装") : tr("sky.plugins.sourceBundled", "内置"),
        },
      ],
    };
  };

  const actionButtons = (
    <>
      <Button size="small" variant="primary" onClick={onOpenInstall}>
        {tr("sky.plugins.actionInstall", "安装/升级")}
      </Button>
      <Button size="small" onClick={() => onOpenTrust()}>
        {tr("sky.plugins.actionKeys", "发布者公钥")}
      </Button>
      <Button
        size="small"
        variant="quiet"
        iconOnly
        aria-label={tr("shared.action.refresh", "刷新")}
        title={tr("shared.action.refresh", "刷新")}
        onClick={onRefresh}
      >
        {REFRESH_ICON}
      </Button>
    </>
  );

  const activeIdx = selected ? selected.versions.findIndex((v) => v.active) : -1;
  const selectedName = selected ? pluginDisplayName(selected) : "";
  const selectedLife = selected ? lifecycleMeta(selected.state) : null;
  const selectedStandaloneTarget =
    selected && selected.source !== "available" && !isDisabledPlugin(selected)
      ? SHELL_SLOTS.find((slot) => slot.pluginId === selected.id && slot.canStandalone && slot.standaloneTarget)
          ?.standaloneTarget
      : undefined;

  return (
    <div className="sp-harness-panel">
      <ListDetailLayout
        listTitle={tr("sky.plugins.listTitle", "已安装")}
        listCount={visiblePlugins.length}
        listActions={actionButtons}
        persistKey="sky.plugins"
        detailSwapKey={selected?.id ?? "empty"}
        mode={mode}
        onModeChange={setMode}
        mobileView={mobileView}
        listToolbar={
          <>
            <FilterBar
              state={filter}
              onChange={setFilter}
              fields={filterFields}
              sorts={sortOptions}
              resultCount={visiblePlugins.length}
              searchPlaceholder={tr("sky.plugins.searchPlaceholder", "搜索插件名或 ID")}
              density={density}
              onDensityChange={setDensity}
            />
            {view === "list" && (
              <div className="sp-list-feedback">
                {(hubError || inventoryError) && <Notice tone="error" text={hubError || inventoryError} />}
                {notice && <Notice tone={notice.tone} title={notice.title} text={notice.text} />}
              </div>
            )}
          </>
        }
        list={
          <WorkbenchList
            items={visiblePlugins}
            getKey={(item) => item.id}
            card={toCard}
            selectedKey={selected?.id ?? null}
            onOpen={openCard}
            density={density}
            ariaLabel={tr("sky.plugins.listAria", "已安装插件列表")}
            empty={
              <EmptyState
                center
                title={
                  plugins.length
                    ? tr("sky.plugins.emptyFilteredTitle", "没有匹配的插件")
                    : tr("sky.plugins.emptyTitle", "尚未安装签名插件")
                }
                text={
                  plugins.length
                    ? tr("sky.plugins.emptyFilteredText", "可调整筛选条件或清空搜索关键词。")
                    : tr("sky.plugins.emptyText", "点击「安装 / 升级」，选择本地 .tar.gz 发布包或输入 HTTPS 链接即可安装。")
                }
                actions={
                  !plugins.length ? (
                    <Button size="small" variant="primary" onClick={onOpenInstall}>
                      {tr("sky.plugins.installFirst", "安装首个插件")}
                    </Button>
                  ) : undefined
                }
              />
            }
          />
        }
        detail={
          <div className="sp-harness-detail">
            {selected && selectedLife ? (
              <>
                <DetailBar
                  leading={<AvatarBadge name={selectedName} size="s" tone={pluginAvatarTone(selected)} />}
                  title={selectedName}
                  subtitle={`${selected.activeVersion ? `v${selected.activeVersion}` : "—"} · ${selected.id}`}
                  onBack={tier === "mobile" ? () => setMobileView("list") : undefined}
                  actions={
                    <>
                      {selectedStandaloneTarget && bridge && (
                        <Button
                          size="small"
                          busy={openingStandalone}
                          disabled={openingStandalone || togglingId !== null || uninstalling}
                          onClick={() => void handleOpenStandalone(selectedStandaloneTarget)}
                        >
                          {tr("sky.plugins.actionPopout", "独立窗口")}
                        </Button>
                      )}
                      {selected.publisher !== "official" && (
                        <Button size="small" onClick={() => onOpenTrust(selected.id)}>
                          {tr("sky.plugins.actionTrustKey", "信任公钥")}
                        </Button>
                      )}
                      {selected.source === "available" && bridge && (
                        <Button
                          size="small"
                          variant="primary"
                          busy={installingId === selected.id}
                          disabled={installingId !== null}
                          onClick={() => void performInstallBundled(selected)}
                        >
                          {tr("sky.plugins.actionInstallBundled", "安装")}
                        </Button>
                      )}
                      {isManageablePlugin(selected) && (
                        <>
                          <Button
                            size="small"
                            variant={isDisabledPlugin(selected) ? "primary" : "default"}
                            busy={togglingId === selected.id}
                            disabled={togglingId !== null || uninstalling}
                            onClick={() => void performSetEnabled(selected, isDisabledPlugin(selected))}
                          >
                            {isDisabledPlugin(selected)
                              ? tr("sky.plugins.actionEnable", "重新启用")
                              : tr("sky.plugins.actionDisable", "停用")}
                          </Button>
                          <Button
                            size="small"
                            variant="danger"
                            disabled={togglingId !== null || uninstalling}
                            onClick={() => setPendingUninstall(selected)}
                          >
                            {tr("sky.plugins.actionUninstall", "卸载")}
                          </Button>
                        </>
                      )}
                    </>
                  }
                />
                <div className="sp-harness-detail-body">
                  {(hubError || inventoryError) && <Notice tone="error" text={hubError || inventoryError} />}
                  {notice && <Notice tone={notice.tone} title={notice.title} text={notice.text} />}
                  {inventory && !inventory.officialKeyConfigured && (
                    <Notice
                      tone="warn"
                      title={tr("sky.plugins.noOfficialKeyTitle", "当前构建未内置官方公钥")}
                      text={tr("sky.plugins.noOfficialKeyText", "")}
                    />
                  )}
                  {isChannelPlugin(selected) && (
                    <Notice
                      tone="info"
                      title={tr("sky.plugins.channelNoticeTitle", "外部渠道统一收口至「秘书」")}
                      text={tr("sky.plugins.channelNoticeText", "")}
                    />
                  )}
                  {selected.error && (
                    <Notice
                      tone="error"
                      title={tr("sky.plugins.errorTitle", "加载或运行异常")}
                      text={selected.error}
                    />
                  )}

                  <ConfigSectionCard
                    title={tr("sky.plugins.cardInfoTitle", "插件概览与签名")}
                    subtitle={tr("sky.plugins.cardInfoSub", "")}
                    badge={
                      <SaveBoundaryPill
                        variant="instant"
                        label={tr("sky.plugins.pillInstant", "启停即时生效")}
                      />
                    }
                  >
                    <PropList
                      items={[
                        {
                          label: tr("sky.plugins.fieldState", "运行状态"),
                          value: <StatusBadge tone={selectedLife.tone}>{selectedLife.label}</StatusBadge>,
                        },
                        { label: tr("sky.plugins.fieldId", "插件 ID"), value: selected.id, mono: true },
                        { label: tr("sky.plugins.fieldCategory", "类别"), value: categoryLabel(pluginCategory(selected)) },
                        { label: tr("sky.plugins.fieldSignature", "验签状态"), value: signatureLabel(selected) },
                        {
                          label: tr("sky.plugins.fieldVersion", "当前版本"),
                          value: selected.activeVersion
                            ? `v${selected.activeVersion}${selected.activeTarget ? ` (${selected.activeTarget})` : ""}`
                            : "—",
                          mono: true,
                        },
                        selected.activeSha256 ? { label: "SHA-256", value: shortSha(selected.activeSha256), mono: true } : null,
                        pluginDescription(selected) ? { label: tr("sky.plugins.fieldDesc", "说明"), value: pluginDescription(selected) } : null,
                      ]}
                    />
                  </ConfigSectionCard>

                  <ConfigSectionCard
                    title={tr("sky.plugins.cardVersionsTitle", "已安装版本与回滚")}
                    count={selected.versions.length}
                    subtitle={tr("sky.plugins.cardVersionsSub", "")}
                    badge={
                      <SaveBoundaryPill
                        variant="effect"
                        label={tr("sky.plugins.pillHotSwap", "热替换生效")}
                      />
                    }
                  >
                    {selected.versions.length > 0 ? (
                      <div className="hikoo-version-list" role="list">
                        {selected.versions.map((ver, idx) => {
                          const isDowngrade = activeIdx >= 0 && ver.version !== selected.activeVersion && idx > activeIdx;
                          const label = isDowngrade
                            ? tr("sky.plugins.verRollback", "回滚至此版本")
                            : tr("sky.plugins.verSwitch", "切换至此版本");
                          return (
                            <div className={`hikoo-version-row${ver.active ? " is-active" : ""}`} role="listitem" key={`${ver.version}@${ver.target}`}>
                              <div className="hikoo-version-info">
                                <span className="sp-mono strong">{`v${ver.version}`}</span>
                                <span className="hikoo-pill-kind">{ver.target}</span>
                                <span className="sp-mono hikoo-version-sha" title={ver.sha256}>{shortSha(ver.sha256)}</span>
                              </div>
                              <div className="hikoo-version-end">
                                {ver.active ? (
                                  <StatusBadge tone="ok">{tr("sky.plugins.verActive", "当前生效")}</StatusBadge>
                                ) : !ver.compatible ? (
                                  <StatusBadge tone="idle">{tr("sky.plugins.verIncompatible", "平台不兼容")}</StatusBadge>
                                ) : (
                                  <Button
                                    size="small"
                                    disabled={switching}
                                    onClick={() => setPendingSwitch({ item: selected, version: ver, isDowngrade })}
                                  >
                                    {label}
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="sp-meta">
                        {tr("sky.plugins.verBundledEmpty", "随桌面壳内置提供，无独立安装包版本记录。")}
                      </p>
                    )}
                  </ConfigSectionCard>
                </div>
              </>
            ) : (
              <div className="sp-harness-empty-detail">
                {(hubError || inventoryError) && <Notice tone="error" text={hubError || inventoryError} />}
                {notice && <Notice tone={notice.tone} title={notice.title} text={notice.text} />}
                <EmptyState
                  center
                  title={tr("sky.plugins.emptyDetailTitle", "选择或安装插件")}
                  text={tr("sky.plugins.emptyDetailText", "安装包均经 Ed25519 签名与 SHA-256 核验，历史版本原地保留可随时安全回滚。")}
                  actions={actionButtons}
                />
              </div>
            )}
          </div>
        }
      />

      <ConfirmDialog
        open={Boolean(pendingSwitch)}
        title={
          pendingSwitch?.isDowngrade
            ? tr("sky.plugins.confirmRollbackTitle", "确认回滚插件版本？")
            : tr("sky.plugins.confirmSwitchTitle", "确认切换插件版本？")
        }
        text={
          pendingSwitch
            ? tr("sky.plugins.confirmSwitchText", "", {
                name: pluginDisplayName(pendingSwitch.item),
                id: pendingSwitch.item.id,
                from: pendingSwitch.item.activeVersion ?? "?",
                to: pendingSwitch.version.version,
                target: pendingSwitch.version.target,
              })
            : ""
        }
        confirmLabel={
          pendingSwitch?.isDowngrade
            ? tr("sky.plugins.confirmRollbackBtn", "确认回滚")
            : tr("sky.plugins.confirmSwitchBtn", "确认切换")
        }
        busy={switching}
        onConfirm={() => {
          if (pendingSwitch) void performSwitch(pendingSwitch);
        }}
        onCancel={() => setPendingSwitch(null)}
      />

      <ConfirmDialog
        open={Boolean(pendingUninstall)}
        title={tr("sky.plugins.confirmUninstallTitle", "确认卸载该插件？")}
        text={
          pendingUninstall
            ? tr("sky.plugins.confirmUninstallText", "", {
                name: pluginDisplayName(pendingUninstall),
                id: pendingUninstall.id,
              })
            : ""
        }
        confirmLabel={tr("sky.plugins.confirmUninstallBtn", "确认卸载")}
        danger
        busy={uninstalling}
        onConfirm={() => {
          if (pendingUninstall) void performUninstall(pendingUninstall);
        }}
        onCancel={() => setPendingUninstall(null)}
      />
    </div>
  );
}
