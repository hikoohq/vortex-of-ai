import { tr } from "../i18n.js";

export {
  supportsTuiLaunch,
  supportsTuiResume,
  supportsDesktopLaunch,
  supportsDesktopDirectory,
  type TuiCapabilityInput,
  type DesktopCapabilityInput,
} from "@hikoo-core/ai-law-contracts";

/** Localized explanation when an engine does not support interactive CLI TUI launch. */
export function tuiLaunchUnsupportedHint(): string {
  return tr(
    "shared.tui.unsupportedHint",
    "当前引擎暂不支持终端 CLI 交互启动或续接。",
  );
}

/** Localized explanation when an engine does not support resuming a historical session in CLI TUI. */
export function tuiResumeUnsupportedHint(): string {
  return tr(
    "shared.tui.resumeUnsupportedHint",
    "当前引擎暂不支持在终端中续接历史会话。",
  );
}

/** Localized explanation when an engine supports neither interactive CLI TUI nor native desktop launch. */
export function unifiedLaunchUnsupportedHint(): string {
  return tr(
    "shared.launch.unsupportedHint",
    "当前引擎暂不支持交互式终端或原生桌面端启动。",
  );
}

/** Straight physical-boundary explanation when a dual-capability identity disables desktop launch due to isolated route. */
export function desktopRouteBoundaryHint(routeMode: "gateway" | "account"): string {
  return routeMode === "gateway"
    ? tr(
        "shared.launch.desktopGatewayBoundary",
        "原生桌面端无法注入万径通隔离网关配置，请改用终端 CLI 启动或切回原生路由。",
      )
    : tr(
        "shared.launch.desktopAccountBoundary",
        "原生桌面端无法注入独立官方账号环境，请改用终端 CLI 启动或切回原生路由。",
      );
}

/** Straight physical-boundary explanation when a pure-desktop identity cannot launch due to isolated route. */
export function desktopPureRouteBoundaryHint(routeMode: "gateway" | "account"): string {
  return routeMode === "gateway"
    ? tr(
        "shared.launch.desktopPureGatewayBoundary",
        "该派生身份已绑定万径通隔离网关，原生桌面端无法读取隔离网关环境；请切回原生路由或改用支持 CLI 的引擎。",
      )
    : tr(
        "shared.launch.desktopPureAccountBoundary",
        "该派生身份已绑定独立官方账号，原生桌面端无法读取隔离账号环境；请切回原生路由或改用支持 CLI 的引擎。",
      );
}
