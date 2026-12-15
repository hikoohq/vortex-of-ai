import type {
  GatewayProtocol,
  HarnessCapabilities,
  HarnessReleaseTier,
} from "@hikoo-core/ai-law-contracts";
import { tr } from "../../i18n.js";
import type { StatusTone } from "../controls.js";
import type { HarnessAdapterSummary, HarnessEntry } from "../harness-manager.js";
import { supportsTuiLaunch } from "../tui-support.js";

export type HarnessExternalKeyConfigKind = NonNullable<HarnessCapabilities["externalKeyConfig"]>;

export type HarnessSkillInjectionKind = NonNullable<HarnessCapabilities["skillInjection"]>;

export type HarnessMatrixCapabilities = HarnessCapabilities;

export type HarnessMatrixAdapterInput = HarnessAdapterSummary;

export type MatrixFilterPreset = "all" | "installed" | "ga" | "managed" | "gateway";

export type MatrixReleaseTier = HarnessReleaseTier | "unverified";

export type MatrixAccessMode = "cli" | "desktop-local" | "desktop-launch" | "unverified";

export type MatrixGatewayMode =
  | "direct"
  | "one-click-export"
  | "export-headless"
  | "pty-wizard"
  | "desktop-wizard"
  | "manual-in-app"
  | "unsupported";

export interface MatrixCellBadge {
  label: string;
  detail?: string;
  title?: string;
  tone: StatusTone;
}

export interface HarnessMatrixRow {
  targetId: string;
  displayName: string;
  kind: "cli" | "desktop";
  unverified: boolean;
  releaseTier: MatrixReleaseTier;
  releaseTierLabel: string;
  releaseTierTitle: string;
  accessMode: MatrixAccessMode;
  accessLabel: string;
  accessTags: string[];
  installedCount: number;
  availableCount: number;
  primaryHarnessId: string | null;
  supportsFullManaged: boolean;
  scenario: MatrixCellBadge;
  gatewayMode: MatrixGatewayMode;
  supportsGateway: boolean;
  gateway: MatrixCellBadge;
  model: MatrixCellBadge;
  mcp: MatrixCellBadge;
  skill: MatrixCellBadge;
  isolation: MatrixCellBadge;
  usageQuota: MatrixCellBadge;
  sortRank: number;
  searchText: string;
}

export interface HarnessMatrixSummary {
  total: number;
  installed: number;
  ga: number;
  managed: number;
  gateway: number;
}

const PROTOCOL_LABELS: Record<GatewayProtocol, string> = {
  "openai-chat": "Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Messages",
};

const PROTOCOL_ORDER: readonly GatewayProtocol[] = [
  "openai-chat",
  "openai-responses",
  "anthropic-messages",
];

function formatProtocolSummary(protocols: readonly GatewayProtocol[]): string {
  const unique = PROTOCOL_ORDER.filter((p) => protocols.includes(p));
  for (const extra of protocols) {
    if (!unique.includes(extra)) unique.push(extra);
  }
  return unique.map((p) => PROTOCOL_LABELS[p] ?? p).join(" · ");
}

function resolveReleaseTier(
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): { tier: MatrixReleaseTier; label: string; title: string } {
  if (unverified) {
    return {
      tier: "unverified",
      label: tr("shared.matrix.tierUnverified", "未核实"),
      title: tr("shared.matrix.tierUnverifiedTitle", "官方独立发行尚未证实，当前不参与能力点亮"),
    };
  }
  const tier: HarnessReleaseTier = caps?.releaseTier ?? (caps?.dispatchOnly ? "launcher-only" : "ga");
  if (tier === "beta") {
    return {
      tier: "beta",
      label: tr("shared.matrix.tierBeta", "公测 Beta"),
      title: tr("shared.matrix.tierBetaTitle", "依赖厂商账号登录或待真人账号完成端到端实测"),
    };
  }
  if (tier === "launcher-only") {
    return {
      tier: "launcher-only",
      label: tr("shared.matrix.tierLauncherOnly", "启动自用"),
      title: tr("shared.matrix.tierLauncherOnlyTitle", "桌面端仅作本地启动与导出 Key 辅助，不参与群聊全托管"),
    };
  }
  return {
    tier: "ga",
    label: tr("shared.matrix.tierGa", "主力 GA"),
    title: tr("shared.matrix.tierGaTitle", "已通过核心协议隔离实机核验，推荐主力使用"),
  };
}

function resolveAccess(
  kind: "cli" | "desktop",
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): { mode: MatrixAccessMode; label: string; tags: string[] } {
  if (unverified) {
    return {
      mode: "unverified",
      label: tr("shared.matrix.accessUnverified", "暂未证实独立发行"),
      tags: [],
    };
  }
  if (kind === "desktop") {
    if (caps?.dispatchOnly) {
      if ((caps.supportedModelProtocols?.length ?? 0) > 0) {
        return {
          mode: "desktop-local",
          label: tr("shared.matrix.accessDesktopHybrid", "桌面 AX · 无头 CLI"),
          tags: [],
        };
      }
      if (caps.releaseTier === "beta") {
        return {
          mode: "desktop-local",
          label: tr("shared.matrix.accessDesktopAx", "桌面 AX 派发"),
          tags: [],
        };
      }
      return {
        mode: "desktop-launch",
        label: tr("shared.matrix.accessDesktopLaunch", "桌面应用"),
        tags: [],
      };
    }
    return {
      mode: "desktop-local",
      label: tr("shared.matrix.accessDesktopLocal", "桌面本地接口"),
      tags: [],
    };
  }
  const tags: string[] = [];
  if (caps?.openDesktop) {
    tags.push(tr("shared.matrix.tagOpenDesktop", "可唤起桌面"));
  }
  return {
    mode: "cli",
    label: tr("shared.matrix.accessCli", "CLI 协议"),
    tags,
  };
}

function resolveScenario(
  targetId: string,
  kind: "cli" | "desktop",
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
  releaseTier: MatrixReleaseTier,
): { supportsFullManaged: boolean; cell: MatrixCellBadge } {
  if (unverified || !caps?.launch) {
    return {
      supportsFullManaged: false,
      cell: {
        label: "—",
        detail: tr("shared.matrix.scenarioUnavailable", "暂不可用"),
        tone: "idle",
      },
    };
  }
  if (caps.dispatchOnly) {
    if ((caps.supportedModelProtocols?.length ?? 0) > 0) {
      return {
        supportsFullManaged: true,
        cell: {
          label: tr("shared.matrix.scenarioDesktopHybrid", "桌面派发 · 网关无头"),
          detail: tr("shared.matrix.scenarioDesktopHybridHint", "公测 · AX 派发 + 内置无头 CLI"),
          tone: "info",
        },
      };
    }
    if (releaseTier === "beta") {
      return {
        supportsFullManaged: false,
        cell: {
          label: tr("shared.matrix.scenarioDesktopDispatch", "桌面派发 · 启动自用"),
          detail: caps.isolatedProfile
            ? tr("shared.matrix.scenarioDesktopDispatchHint", "公测 · 无障碍派发与独立配置")
            : tr("shared.matrix.scenarioDesktopDispatchSharedHint", "公测 · 无障碍派发（共享配置）"),
          tone: "info",
        },
      };
    }
    return {
      supportsFullManaged: false,
      cell: {
        label: tr("shared.matrix.scenarioLaunchOnly", "仅启动自用"),
        detail: tr("shared.matrix.scenarioLaunchOnlyHint", "暂不支持群聊全托管"),
        tone: "waiting",
      },
    };
  }
  if (kind === "desktop") {
    return {
      supportsFullManaged: true,
      cell: {
        label: tr("shared.matrix.scenarioDesktopManaged", "全托管 · 秘书 · 接力"),
        detail: tr("shared.matrix.scenarioNoWorkbench", "不含 CLI 工作台"),
        tone: "ok",
      },
    };
  }
  const cliLabel = supportsTuiLaunch(caps)
    ? tr("shared.matrix.scenarioFull", "全托管 · 秘书 · 接力 · 工作台")
    : tr("shared.matrix.scenarioCliManaged", "全托管 · 秘书 · 接力");
  if (releaseTier === "beta") {
    const byokOnly =
      !caps.identityLogin &&
      (caps.supportedModelProtocols?.length ?? 0) > 0 &&
      !caps.externalKeyConfig;
    return {
      supportsFullManaged: true,
      cell: {
        label: cliLabel,
        detail: byokOnly
          ? tr("shared.matrix.scenarioBetaByokHint", "公测 · 支持直连网关 / API Key")
          : tr("shared.matrix.scenarioBetaHint", "公测 · 需厂商登录"),
        tone: "info",
      },
    };
  }
  return {
    supportsFullManaged: true,
    cell: {
      label: cliLabel,
      tone: "ok",
    },
  };
}

function resolveGateway(
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): { mode: MatrixGatewayMode; supportsGateway: boolean; cell: MatrixCellBadge } {
  if (unverified) {
    return {
      mode: "unsupported",
      supportsGateway: false,
      cell: { label: "—", tone: "idle" },
    };
  }
  const protocols = caps?.supportedModelProtocols ?? [];
  if (protocols.length > 0) {
    const protoText = formatProtocolSummary(protocols);
    const hasModelsJson =
      caps?.externalKeyConfig === "workbuddy-models-json" ||
      caps?.externalKeyConfig === "codebuddy-models-json";
    return {
      mode: "direct",
      supportsGateway: true,
      cell: {
        label: tr("shared.matrix.gatewayDirect", "直挂网关"),
        detail: hasModelsJson ? `${protoText} · models.json` : protoText,
        title: hasModelsJson
          ? tr(
              "shared.matrix.gatewayDirectAndModelsJsonTitle",
              "支持直连万径通网关（{protocols}），并可在万径通一键写入本地 models.json",
              { protocols: protoText },
            )
          : protoText,
        tone: "ok",
      },
    };
  }
  if (caps?.externalKeyConfig === "workbuddy-models-json") {
    return {
      mode: "one-click-export",
      supportsGateway: true,
      cell: {
        label: tr("shared.matrix.gatewayOneClick", "一键写导出 Key"),
        detail: "Chat · Responses",
        title: tr(
          "shared.matrix.gatewayOneClickTitle",
          "可在「万径通」一键写入 models.json 并自动热加载",
        ),
        tone: "info",
      },
    };
  }
  if (caps?.externalKeyConfig === "codebuddy-models-json") {
    return {
      mode: "export-headless",
      supportsGateway: true,
      cell: {
        label: tr("shared.matrix.gatewayExportHeadless", "导出 Key 写配置"),
        detail: tr("shared.matrix.gatewayExportHeadlessHint", "无头/TUI · Chat"),
        title: tr(
          "shared.matrix.gatewayExportHeadlessTitle",
          "仅无头/TUI 经 models.json 免登录直连 Chat；ACP 仍需厂商账号登录",
        ),
        tone: "waiting",
      },
    };
  }
  const extCfg = caps?.externalKeyConfig as string | undefined;
  if (extCfg === "qoder-pty-wizard") {
    return {
      mode: "pty-wizard",
      supportsGateway: false,
      cell: {
        label: tr("shared.matrix.gatewayManual", "账号内手动配"),
        detail: tr("shared.matrix.gatewayPtyWizardHint", "实验 PTY 向导待实测"),
        title: tr(
          "shared.matrix.gatewayPtyWizardTitle",
          "当前需先完成厂商登录并在应用内手动配置；PTY 自动向导尚未经真机实测，不计入直连支持",
        ),
        tone: "waiting",
      },
    };
  }
  if (extCfg === "trae-desktop-wizard") {
    return {
      mode: "desktop-wizard",
      supportsGateway: false,
      cell: {
        label: tr("shared.matrix.gatewayManual", "账号内手动配"),
        detail: tr("shared.matrix.gatewayDesktopWizardHint", "实验 AX 向导待实测"),
        title: tr(
          "shared.matrix.gatewayDesktopWizardTitle",
          "当前需先登录并在桌面端手动配置自定义模型；macOS 无障碍向导尚未经真机实测，不计入直连支持",
        ),
        tone: "waiting",
      },
    };
  }
  if (extCfg === "manual-in-app") {
    return {
      mode: "manual-in-app",
      supportsGateway: false,
      cell: {
        label: tr("shared.matrix.gatewayManual", "账号内手动配"),
        detail: tr("shared.matrix.gatewayManualHint", "登录后配置"),
        tone: "waiting",
      },
    };
  }
  return {
    mode: "unsupported",
    supportsGateway: false,
    cell: {
      label: tr("shared.matrix.unsupported", "暂不支持"),
      tone: "idle",
    },
  };
}

function resolveModel(
  kind: "cli" | "desktop",
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): MatrixCellBadge {
  if (unverified) return { label: "—", tone: "idle" };
  if (caps?.modelOverride) {
    const efforts = caps.reasoningEfforts?.filter(Boolean) ?? [];
    const detailParts: string[] = [];
    const titleParts: string[] = [];
    if (efforts.length > 0) {
      detailParts.push(tr("shared.matrix.withEffort", "含推理档位"));
      titleParts.push(efforts.join(" / "));
    }
    if (caps.contextWindowOverride) {
      detailParts.push(tr("shared.matrix.withContextWindow", "含上下文覆写"));
      titleParts.push(tr("shared.matrix.withContextWindowTitle", "支持客户端覆写上下文窗口"));
    }
    return {
      label: tr("shared.matrix.supported", "支持"),
      detail: detailParts.length > 0 ? detailParts.join(" · ") : undefined,
      title: titleParts.length > 0 ? titleParts.join(" · ") : undefined,
      tone: "ok",
    };
  }
  return {
    label:
      kind === "desktop"
        ? tr("shared.matrix.modelInApp", "应用内选")
        : tr("shared.matrix.unsupported", "暂不支持"),
    tone: "idle",
  };
}

function resolveMcp(
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): MatrixCellBadge {
  if (unverified) return { label: "—", tone: "idle" };
  if (caps?.mcp) {
    return { label: tr("shared.matrix.supported", "支持"), tone: "ok" };
  }
  return { label: tr("shared.matrix.unsupported", "暂不支持"), tone: "idle" };
}

function resolveSkill(
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): MatrixCellBadge {
  if (unverified) return { label: "—", tone: "idle" };
  if (!caps?.skills) {
    return { label: tr("shared.matrix.unsupported", "暂不支持"), tone: "idle" };
  }
  if (caps.skillInjection === "prompt") {
    return {
      label: tr("shared.matrix.skillPrompt", "提示词挂载"),
      tone: "info",
    };
  }
  return {
    label: tr("shared.matrix.skillNative", "原生目录"),
    tone: "ok",
  };
}

function resolveIsolation(
  caps: HarnessMatrixCapabilities | undefined,
  unverified: boolean,
): MatrixCellBadge {
  if (unverified) return { label: "—", tone: "idle" };
  if (caps?.isolatedProfile && caps?.identityLogin) {
    return {
      label: tr("shared.matrix.isoAccountPool", "多账号池"),
      detail: tr("shared.matrix.isoProfileDetail", "独立配置隔离"),
      tone: "ok",
    };
  }
  if (caps?.isolatedProfile) {
    return {
      label: tr("shared.matrix.isoProfileOnly", "独立配置目录"),
      tone: "ok",
    };
  }
  return { label: tr("shared.matrix.unsupported", "暂不支持"), tone: "idle" };
}

function resolveUsageQuota(
  adapter: HarnessMatrixAdapterInput,
  unverified: boolean,
): MatrixCellBadge {
  if (unverified) return { label: "—", tone: "idle" };
  const usage = Boolean(adapter.supportsUsage);
  const quota = Boolean(adapter.supportsOfflineQuota);
  const manualOnlineQuota = adapter.capabilities?.quotaMode === "manual-online";
  if (usage && quota) {
    if (manualOnlineQuota) {
      return {
        label: tr("shared.matrix.usageAndOnlineQuota", "用量 + 手动查额度"),
        detail: tr("shared.matrix.onlineQuotaHint", "在线查询 · 需登录"),
        title: tr(
          "shared.matrix.onlineQuotaTitle",
          "需在官方账号登录后手动触发在线查询，非本地离线快照",
        ),
        tone: "info",
      };
    }
    return {
      label: tr("shared.matrix.usageAndQuota", "用量 + 离线额度"),
      tone: "ok",
    };
  }
  if (quota) {
    if (manualOnlineQuota) {
      return {
        label: tr("shared.matrix.onlineQuotaOnly", "手动查额度"),
        detail: tr("shared.matrix.onlineQuotaHint", "在线查询 · 需登录"),
        title: tr(
          "shared.matrix.onlineQuotaTitle",
          "需在官方账号登录后手动触发在线查询，非本地离线快照",
        ),
        tone: "waiting",
      };
    }
    return {
      label: tr("shared.matrix.quotaOnly", "离线额度"),
      tone: "info",
    };
  }
  if (usage) {
    return {
      label: tr("shared.matrix.usageOnly", "历史用量"),
      tone: "info",
    };
  }
  return { label: "—", tone: "idle" };
}

function computeSortRank(row: {
  unverified: boolean;
  releaseTier: MatrixReleaseTier;
  installedCount: number;
  availableCount: number;
  supportsFullManaged: boolean;
  gatewayMode: MatrixGatewayMode;
  kind: "cli" | "desktop";
}): number {
  if (row.unverified || row.releaseTier === "unverified") return 90;
  let tier = 50;
  if (row.releaseTier === "ga") {
    if (row.supportsFullManaged && row.gatewayMode === "direct") tier = 10;
    else if (row.supportsFullManaged && row.kind === "cli") tier = 15;
    else if (row.supportsFullManaged && row.kind === "desktop") tier = 20;
    else tier = 25;
  } else if (row.releaseTier === "beta") {
    tier = 30;
  } else if (row.gatewayMode === "one-click-export") {
    tier = 40;
  } else {
    tier = 50;
  }

  // Slightly lift locally registered engines within the same capability tier.
  if (row.availableCount > 0) return tier - 4;
  if (row.installedCount > 0) return tier - 2;
  return tier;
}

export function buildHarnessCapabilityMatrix(
  adapters: readonly HarnessMatrixAdapterInput[],
  harnesses: readonly HarnessEntry[],
): HarnessMatrixRow[] {
  const harnessesByTarget = new Map<string, HarnessEntry[]>();
  for (const h of harnesses) {
    const list = harnessesByTarget.get(h.targetId);
    if (list) list.push(h);
    else harnessesByTarget.set(h.targetId, [h]);
  }

  const rows: HarnessMatrixRow[] = adapters.map((adapter) => {
    const kind: "cli" | "desktop" = adapter.kind === "desktop" ? "desktop" : "cli";
    const caps = adapter.capabilities;
    const unverified = Boolean(caps && caps.detect === false && caps.launch === false);

    const matched = harnessesByTarget.get(adapter.targetId) ?? [];
    const available = matched.filter((h) => h.available);
    const primary = available[0] ?? matched[0] ?? null;

    const release = resolveReleaseTier(caps, unverified);
    const access = resolveAccess(kind, caps, unverified);
    const scenario = resolveScenario(adapter.targetId, kind, caps, unverified, release.tier);
    const gateway = resolveGateway(caps, unverified);
    const model = resolveModel(kind, caps, unverified);
    const mcp = resolveMcp(caps, unverified);
    const skill = resolveSkill(caps, unverified);
    const isolation = resolveIsolation(caps, unverified);
    const usageQuota = resolveUsageQuota(adapter, unverified);

    const sortRank = computeSortRank({
      unverified,
      releaseTier: release.tier,
      installedCount: matched.length,
      availableCount: available.length,
      supportsFullManaged: scenario.supportsFullManaged,
      gatewayMode: gateway.mode,
      kind,
    });

    const displayName = adapter.displayName?.trim() || adapter.targetId;
    const searchText = [
      displayName,
      adapter.targetId,
      release.tier,
      release.label,
      access.label,
      ...access.tags,
      scenario.cell.label,
      scenario.cell.detail ?? "",
      gateway.cell.label,
      gateway.cell.detail ?? "",
      model.label,
      model.detail ?? "",
      skill.label,
      usageQuota.label,
      usageQuota.detail ?? "",
      ...(caps?.supportedModelProtocols ?? []),
    ]
      .join(" ")
      .toLowerCase();

    return {
      targetId: adapter.targetId,
      displayName,
      kind,
      unverified,
      releaseTier: release.tier,
      releaseTierLabel: release.label,
      releaseTierTitle: release.title,
      accessMode: access.mode,
      accessLabel: access.label,
      accessTags: access.tags,
      installedCount: matched.length,
      availableCount: available.length,
      primaryHarnessId: primary?.id ?? null,
      supportsFullManaged: scenario.supportsFullManaged,
      scenario: scenario.cell,
      gatewayMode: gateway.mode,
      supportsGateway: gateway.supportsGateway,
      gateway: gateway.cell,
      model,
      mcp,
      skill,
      isolation,
      usageQuota,
      sortRank,
      searchText,
    };
  });

  rows.sort(
    (a, b) =>
      a.sortRank - b.sortRank ||
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" }) ||
      a.targetId.localeCompare(b.targetId),
  );
  return rows;
}

export function summarizeHarnessMatrix(rows: readonly HarnessMatrixRow[]): HarnessMatrixSummary {
  let installed = 0;
  let ga = 0;
  let managed = 0;
  let gateway = 0;
  for (const row of rows) {
    if (row.installedCount > 0) installed += 1;
    if (row.releaseTier === "ga") ga += 1;
    if (row.supportsFullManaged) managed += 1;
    if (row.supportsGateway) gateway += 1;
  }
  return { total: rows.length, installed, ga, managed, gateway };
}

export function filterHarnessMatrixRows(
  rows: readonly HarnessMatrixRow[],
  preset: MatrixFilterPreset,
  query: string,
): HarnessMatrixRow[] {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (preset === "installed" && row.installedCount === 0) return false;
    if (preset === "ga" && row.releaseTier !== "ga") return false;
    if (preset === "managed" && !row.supportsFullManaged) return false;
    if (preset === "gateway" && !row.supportsGateway) return false;
    if (needle && !row.searchText.includes(needle)) return false;
    return true;
  });
}
