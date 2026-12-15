# Vortex of AI (`hikoohq/vortex-of-ai`)

Clean, zero-business-coupling TypeScript monorepo. Every bundle is strictly typed, cross-platform (macOS / Windows / Linux / Web where applicable), and organized as an acyclic dependency graph.

## Bundles

| Package | Directory | 中文 · 英文意象 | 职责 |
| --- | --- | --- | --- |
| `@hikoo-core/ai-law-contracts` | `packages/ai-law-contracts` | AI之律 · Law of AI | 零依赖纯 TS 契约与协议法典（插件 Manifest、能力接口、RPC/IPC 信封、UI 宿主桥协议、Harness 适配器契约） |
| `@hikoo-core/ai-tide-core` | `packages/ai-tide-core` | AI的涌流 · Tide of AI | Node 底层传输与进程原语（跨平台进程/二进制发现、stdio 行流、双向 JSON-RPC Peer、原子 JSON 存储） |
| `@hikoo-core/ai-weaver-ui` | `packages/ai-weaver-ui` | AI的织者 · Weaver of AI | 纯 TypeScript + CSS 多端公共界面组件库（古典典籍书册视觉，零 Swift、零业务耦合） |
| `@hikoo-core/ai-scroll-spec` | `packages/ai-scroll-spec` | AI之卷 · Scroll of AI | 开放资源、运行时解析与 Skill 冻结。见 [规范](packages/ai-scroll-spec/SPEC.md)。 |
| `@hikoo-core/ai-throne-runtime` | `packages/ai-throne-runtime` | AI之座 · Throne of AI | 极薄、无业务感知的插件运行时（发现、加载、隔离数据目录、能力注册表、RPC 路由、生命周期管理） |
| `@hikoo-core/ai-chase-runtime` | `packages/ai-chase-runtime` | 逐AI之旅 · AIChase | 极薄、无业务感知的 Harness 编排运行时（管理适配器插件、安装探测、隔离会话执行与事件流） |
| `@hikoo-core/ai-sky-shell` | `packages/ai-sky-shell` | AI的穹顶 · Sky of AI | 跨 macOS / Windows / Linux 统一 Electron 桌面壳（窗口、安全 IPC、插件页面承载、原生目录/主题能力，零业务逻辑） |

Harness 适配器插件在 `market-of-ai` 的 `harness-adapters/` 维护。

## Dependency Graph (Strictly Acyclic, L0–L4)

```text
L0  @hikoo-core/ai-law-contracts (zero deps, browser & Node safe)
L1  ├── @hikoo-core/ai-scroll-spec    → ai-law-contracts
    ├── @hikoo-core/ai-tide-core      → ai-law-contracts
    └── @hikoo-core/ai-weaver-ui      → ai-law-contracts
L2  @hikoo-core/ai-chase-runtime      → ai-law-contracts
L3  @hikoo-core/ai-throne-runtime     → ai-law-contracts, ai-scroll-spec, ai-tide-core, ai-chase-runtime
L4  @hikoo-core/ai-sky-shell          → ai-law-contracts, ai-scroll-spec, ai-tide-core, ai-weaver-ui, ai-throne-runtime
```

## Build & Verify

```sh
pnpm install
pnpm typecheck
pnpm build
```

## Shared desktop entry

After building, `pnpm desktop:dev` opens the Hikoo tool list. `pnpm desktop:dev --open <pluginId>` opens the installed tool directly. Both commands use the same application icon and shell instance for the selected `HIKOO_HOME`. Reopening a tool focuses its existing window and keeps its draft.

The shell connects to the resident Throne Daemon for its selected home. Installed tools run in workers. The daemon owns the signed release registry, MCP credentials and confirmations, and live harness sessions. Closing a window leaves the daemon running. The packaged desktop registers a user-level service by default. The tray offers **Start at login** and **Quit Hikoo and background service**.

The CLI entry is `packages/ai-throne-runtime/dist/cli.js` after building. Its commands include `status`, `start`, `quit`, `trust <third-party-plugin-id> <public.pem>`, `install <absolute-archive-path-or-HTTPS-URL> <signature.json>`, and `rollback <id> <version> <target>`. The first install of a third-party native Harness adapter also requires `--allow-adapter`. Official plugin IDs use the public key embedded when packaging. Supply that key to `pnpm pack:desktop --key <public.pem> --out <directory>`. On macOS, `--identity` selects the signing identity.

The main window lists MCP declarations even when no tool plugin is installed. Select an MCP and Harness installation to review the effective executable or URL, enter credentials, and check its connection. The underlying API uses `mcp.preview` then `mcp.confirm` with the preview digest. A changed target requires a new confirmation. Sessions open through `harness.openSession` using an installation ID, tool selections and the project directory. Session operations and events use the authenticated caller identity.

Installed releases support ordinary calls draining on the old worker and adapter sessions pinning their original worker. A gateway declaring `exclusivePort` may implement `gateway.drain` to stop accepting connections and return true after its connections drain, and `gateway.resume` to reopen admission if the transfer is deferred. The operator may confirm an exclusive handoff with `--handoff`. A failed activation restores the previous version.

## License and privacy

Each package states its license in its `package.json`; [LICENSING.md](LICENSING.md) explains the split. [PRIVACY.md](PRIVACY.md) lists every network connection the app makes and how to turn each off.
