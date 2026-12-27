简体中文 | [English](./README_EN.md)

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases/latest)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-green)](./LICENSING.md)

# 核心基座 · Vortex of AI

Vortex 是 Hikoo 在 macOS、Windows 和 Linux 上共用的 TypeScript 桌面基座。产品功能由应用插件提供，底座按照无环的 L0–L4 依赖关系组织。

## 下载安装

从 [Hikoo Releases](https://github.com/hikoohq/hikoo/releases/latest) 下载适合系统与架构的 `Hikoo-` 主应用安装包。

## L0–L4 分层架构

箭头从依赖方指向被依赖的包。

```mermaid
flowchart TB
    Sky["L4 @hikoo-core/ai-sky-shell"]
    Throne["L3 @hikoo-core/ai-throne-runtime"]
    Chase["L2 @hikoo-core/ai-chase-runtime"]
    Scroll["L1 @hikoo-core/ai-scroll-spec"]
    Tide["L1 @hikoo-core/ai-tide-core"]
    Weaver["L1 @hikoo-core/ai-weaver-ui"]
    Law["L0 @hikoo-core/ai-law-contracts"]

    Sky --> Law
    Sky --> Scroll
    Sky --> Tide
    Sky --> Weaver
    Sky --> Throne
    Throne --> Law
    Throne --> Scroll
    Throne --> Tide
    Throne --> Chase
    Chase --> Law
    Scroll --> Law
    Tide --> Law
    Weaver --> Law
```

## Workspace 包

| 包 | 层级 | 目录 | 职责 | 许可 |
| --- | --- | --- | --- | --- |
| `@hikoo-core/ai-law-contracts` | L0 | [ai-law-contracts](./packages/ai-law-contracts/) | 插件清单、能力接口、跨进程消息与 Harness 契约 | Apache-2.0 |
| `@hikoo-core/ai-scroll-spec` | L1 | [ai-scroll-spec](./packages/ai-scroll-spec/) | 开放资源格式、校验与读取，含 Skill 运行副本 | Apache-2.0，规范正文 CC-BY-4.0 |
| `@hikoo-core/ai-tide-core` | L1 | [ai-tide-core](./packages/ai-tide-core/) | 进程与可执行文件发现、底层传输、JSON-RPC 和原子存储 | Apache-2.0 |
| `@hikoo-core/ai-weaver-ui` | L1 | [ai-weaver-ui](./packages/ai-weaver-ui/) | 平台共用的 TypeScript 与 CSS 界面组件 | Apache-2.0 |
| `@hikoo-core/ai-chase-runtime` | L2 | [ai-chase-runtime](./packages/ai-chase-runtime/) | Harness 安装探测、会话编排、执行隔离与事件流 | AGPL-3.0-only |
| `@hikoo-core/ai-throne-runtime` | L3 | [ai-throne-runtime](./packages/ai-throne-runtime/) | 常驻守护进程、插件隔离与生命周期、能力路由和签名分发 | AGPL-3.0-only |
| `@hikoo-core/ai-sky-shell` | L4 | [ai-sky-shell](./packages/ai-sky-shell/) | Electron 桌面壳、窗口与原生能力、安全 IPC 和插件承载 | AGPL-3.0-only |

## 开放数据与扩展契约

- `~/.hikoo` 是默认数据目录，`HIKOO_HOME` 可指定其他位置。[开放资源规范](./packages/ai-scroll-spec/SPEC.md) 定义工作区、身份、Skill、MCP 和网关等资源的存放与格式。
- 常驻守护进程负责插件加载、能力授权和调用路由。插件在各自的 worker 中运行，拥有独立数据目录。官方引擎适配器与消息渠道由 [Market of AI](https://github.com/hikoohq/market-of-ai) 维护。

## 本地开发与验证

使用 Node.js 22.12 或更新版本与 pnpm 10.31.0，在仓库根目录执行。

```sh
pnpm install --frozen-lockfile && pnpm run verify
```

`verify` 包含构建、依赖环与包边界检查、发布卫生检查、类型检查和单元测试。也可单独运行 `pnpm run build` 或 `pnpm run typecheck`。

`pnpm desktop:dev` 启动桌面壳，连接当前数据目录的守护进程并默认显示目录页。`pnpm desktop:dev --open <pluginId>` 打开已安装且支持独立窗口的插件。

可用 `node packages/ai-throne-runtime/dist/cli.js install <absolute-archive-path-or-https-url> <signature.json>` 安装受信任发布者签名的插件。社区插件、第三方原生适配器和第三方消息渠道需要隔离策略，请通过 Market of AI 安装。

## 许可与隐私

仓库根许可为 [AGPL-3.0-only](./LICENSE)。底层契约、开放格式实现、核心原语和共用界面组件采用 Apache-2.0。开放资源规范正文 [SPEC.md](./packages/ai-scroll-spec/SPEC.md) 采用 CC-BY-4.0。各包的许可分界见 [LICENSING.md](./LICENSING.md)，应用的联网行为见 [PRIVACY.md](./PRIVACY.md)。
