# Licensing

Each package in this repository carries its own license:

| Path | License |
| --- | --- |
| `packages/ai-law-contracts` | Apache-2.0 |
| `packages/ai-scroll-spec`, including `schema.json` and `examples.json` | Apache-2.0 |
| `packages/ai-scroll-spec/SPEC.md`, the specification text | CC-BY-4.0 |
| `packages/ai-tide-core` | Apache-2.0 |
| `packages/ai-weaver-ui` | Apache-2.0 |
| `packages/ai-chase-runtime` | AGPL-3.0-only |
| `packages/ai-throne-runtime` | AGPL-3.0-only |
| `packages/ai-sky-shell` | AGPL-3.0-only |
| Everything else | AGPL-3.0-only, see the root `LICENSE` |

Each package directory holds its own `LICENSE`. Apache-2.0 packages also hold a `NOTICE`, which redistributions must keep.

The contracts, the open data specification, the shared core and the UI kit are Apache-2.0, so plugins and independent apps, closed-source ones included, can build on them. The runtime and the desktop shell are AGPL-3.0, so improvements to them stay open.

Release artifacts carry their licenses. Every plugin archive contains its `LICENSE`, its `NOTICE` and a `THIRD_PARTY_NOTICES.txt` listing the packages bundled into it. The desktop app keeps the same files in `Contents/Resources/legal`.

The Hikoo name and logo are not licensed under any of these licenses.
