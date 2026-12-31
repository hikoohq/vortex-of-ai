[简体中文](./README.md) | English

[![Hikoo](https://img.shields.io/badge/Project-Hikoo-blue)](https://github.com/hikoohq/hikoo)
[![Releases](https://img.shields.io/badge/Desktop-Releases-blue)](https://github.com/hikoohq/hikoo/releases/latest)
[![Website](https://img.shields.io/badge/Hikoo-Website-555)](https://hikoohq.com)
[![License](https://img.shields.io/badge/License-AGPL--3.0%20%2F%20Apache--2.0-green)](./LICENSING.md)

# Vortex of AI

Vortex is Hikoo's shared TypeScript desktop foundation for macOS, Windows, and Linux. Application plugins supply product features, and the foundation follows an acyclic L0–L4 dependency graph.

## Download & Install

Download the `Hikoo-` main app installer for your operating system and architecture from [Hikoo Releases](https://github.com/hikoohq/hikoo/releases/latest).

## L0–L4 Architecture

Arrows point from each package to its dependencies.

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

## Workspace Packages

| Package | Layer | Directory | Responsibility | License |
| --- | --- | --- | --- | --- |
| `@hikoo-core/ai-law-contracts` | L0 | [ai-law-contracts](./packages/ai-law-contracts/) | Plugin manifests, capability interfaces, cross-process messages, and Harness contracts | Apache-2.0 |
| `@hikoo-core/ai-scroll-spec` | L1 | [ai-scroll-spec](./packages/ai-scroll-spec/) | Open resource formats, validation, and loading, including runtime Skill copies | Apache-2.0, specification text CC-BY-4.0 |
| `@hikoo-core/ai-tide-core` | L1 | [ai-tide-core](./packages/ai-tide-core/) | Process and executable discovery, transport, JSON-RPC, and atomic storage | Apache-2.0 |
| `@hikoo-core/ai-weaver-ui` | L1 | [ai-weaver-ui](./packages/ai-weaver-ui/) | Shared TypeScript and CSS UI components | Apache-2.0 |
| `@hikoo-core/ai-chase-runtime` | L2 | [ai-chase-runtime](./packages/ai-chase-runtime/) | Harness installation probes, session orchestration, execution isolation, and event streams | AGPL-3.0-only |
| `@hikoo-core/ai-throne-runtime` | L3 | [ai-throne-runtime](./packages/ai-throne-runtime/) | Resident daemon, isolated plugin lifecycle, capability routing, and signed distribution | AGPL-3.0-only |
| `@hikoo-core/ai-sky-shell` | L4 | [ai-sky-shell](./packages/ai-sky-shell/) | Electron desktop shell, windows and native facilities, secure IPC, and plugin hosting | AGPL-3.0-only |

## Open Data & Extension Contracts

- `~/.hikoo` is the default data directory. Set `HIKOO_HOME` to choose another location. The [open resource specification](./packages/ai-scroll-spec/SPEC.md) defines storage and formats for workspaces, identities, Skills, MCP, and gateways.
- The resident daemon loads plugins, authorizes capabilities, and routes calls. Plugins run in workers with separate data directories. [Market of AI](https://github.com/hikoohq/market-of-ai) maintains the official engine adapters and messaging channels.

## Local Development & Verification

Use Node.js 22.12 or later and pnpm 10.31.0. Run from the repository root.

```sh
pnpm install --frozen-lockfile && pnpm run verify
```

`verify` builds the workspace and runs cycle and package boundary checks, publication hygiene checks, type checking, and unit tests. You can also run `pnpm run build` or `pnpm run typecheck` separately.

`pnpm desktop:dev` starts the shell, connects to the daemon for the active data directory, and shows the catalog page by default. Use `pnpm desktop:dev --open <pluginId>` to open an installed plugin that supports a standalone window.

Use `node packages/ai-throne-runtime/dist/cli.js install <absolute-archive-path-or-https-url> <signature.json>` to install plugins signed by a trusted publisher. Use Market of AI to install community plugins, third-party native adapters and third-party messaging channels with the required isolation policy.

## License & Privacy

The root license is [AGPL-3.0-only](./LICENSE). The low-level contracts, open-format implementation, core primitives, and shared UI components use Apache-2.0. The open resource specification text in [SPEC.md](./packages/ai-scroll-spec/SPEC.md) uses CC-BY-4.0. See [LICENSING.md](./LICENSING.md) for the package license split and [PRIVACY.md](./PRIVACY.md) for network behavior.
