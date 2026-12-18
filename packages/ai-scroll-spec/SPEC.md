# Hikoo open resources, version 1

The home directory defaults to `~/.hikoo`. Set `HIKOO_HOME` to choose a different directory. Producers and consumers can use these files without a running service or an installed plugin.

| Directory and filename | Contents |
| --- | --- |
| `skills/<id>/SKILL.md` | UTF-8 Markdown. Optional leading YAML frontmatter supplies top-level `name` and `description`. Consumers support plain, quoted, folded and literal scalar text. When either is missing, display the directory ID for that field and warn. |
| `skills/<id>/.hikoo-skill.json` | Optional metadata including `tags` and `targetId`. |
| `mcp/<id>.json` | A stdio or remote MCP server configuration. |
| `combinations/<id>.json` | A display name and ordered list of Skill or MCP references. |
| `harnesses/<id>.json` | One installation with matching `id`, adapter `targetId`, installed `entryPath`, and optional `label`. Probe on use for availability and version. |
| `identities/<id>.json` | A saved identity with an optional Harness installation binding. |
| `gateways/<id>.json` | A provider (`entryKind` omitted or `"provider"`), model group (`"group"`), or external gateway (`"external"`). See [Model gateways](#model-gateways). |
| `network-routing.json` | **Stable.** Proxy nodes, ordered domain and IP routing rules, `defaultNodeId`, optional `harnessLockdown` and `marketMirrorUrl`. Node credentials are stored in the Vault under `proxy-node/<id>`. |
| `user-tags.json` | **Stable.** Personal tags and categories, keyed by `<kind>:<id>` in `items` and optional `categories`. `migratedLegacy` records one-time migration. |
| `echoes/sources.json` | **Stable.** Session archive scope. `includeStandalone` and `includeNative` default to `true`. `disabledWorkspaces` and `disabledTargets` default to empty arrays of IDs. |
| `echoes/meta.json` | **Stable.** `entries` associates an archive session key with an optional `note` and `updatedAt`. Personal session tags use `items["session:<session-key>"]` in `user-tags.json`. |
| `knowledge/` | **Stable.** Readable UTF-8 Markdown with optional YAML frontmatter. See [Knowledge and historian defaults](#knowledge-and-historian-defaults). |
| `historian.json` | **Stable.** Global historian defaults such as the selected identity or Harness, invocation schedule and instruction. |
| `echoes/index.json` | **Internal/private cache.** Echoes can rebuild it. Third-party tools must leave it to Echoes. |
| `workspaces/<id>.json` | A named, existing workspace root. |

IDs comprise one to 64 lowercase ASCII letters, digits or hyphens, starting with a letter or digit. Exclude the reserved IDs `con`, `prn`, `aux`, `nul`, `com1` through `com9` and `lpt1` through `lpt9`.

Each JSON document carries a string `specVersion`, such as `"1"` or `"1.1"`. An unknown major produces a diagnostic for that entry and preserves the file. Read the directory on demand. Collect errors per entry. Update by renaming a temporary file in the same directory. Preserve unknown fields on edits, including extensions on retained combination items and credential references. Put vendor additions under `x-<vendor>`. The directory determines which definition in [the schema](schema.json) to apply. Path identities, secret namespaces and filesystem checks also require the surrounding resource context. [Conformance examples](examples.json) distinguish readable entries from runnable selections.

Resources can declare `tags` and up to 16 `categories`. Each category is a single line of up to 40 characters. Personal labels live in `user-tags.json`. Startup migration preserves resource `tags` and `categories` and cleans up legacy Hikoo fields such as `userTags`, `localCategories`, and `category`.

Readers ignore unknown optional fields, and writers preserve them when changing known fields. Older catalog readers report an unrecognized enum such as `entryKind: "external"` on the affected entry and load the remaining entries. Readers of singleton documents report invalid known values through the corresponding configuration reader. `user-tags.json` and `network-routing.json` currently use `specVersion: "1"`.

## Stability

Version 1 of these files is stable unless marked otherwise. Within a major version, changes only add optional fields; a breaking change raises the major `specVersion`. Entries marked internal, [project groups](#project-groups-internal) and [group-chat events](#group-chat-events-internal), including `messages/cursors.json`, describe internal formats of the Hikoo main app. They are documented for reference only, carry no compatibility promise and may change in any release.

This specification covers files only. The local Hikoo service and the plugin SDK are experimental and may change without notice.

## Model gateways

A provider supplies `upstreamUrl` and `protocol`, with optional `adapter`, `proxy`, `models` (`{ id, requestModel?, contextLength?, maxOutputTokens? }`), and other provider settings. A model group (`entryKind: "group"`) is protocol-agnostic and supplies `routes` or `virtualModels`, with optional `strategy` and `failover`; `protocol` is deprecated on groups (optional on read and ignored at runtime).

An external gateway requires `specVersion`, `entryKind: "external"`, `protocol` (`openai-chat`, `openai-responses`, or `anthropic-messages`), and an HTTP(S) `endpoint`. The endpoint is a base URL without credentials, query, or fragment. Consumers remove trailing slashes. For OpenAI-compatible APIs include the API base path, such as `/v1`. When the external endpoint requires a key, declare `apiKey: { "$secret": "gateway/<file-id>/apiKey" }`. The user manages the value in desktop settings. The Vault keeps it separate from plugin keys.

Optional fields are `name`, `description`, `categories`, `tags`, `defaultModel`, `models` with `{ id, requestModel?, contextLength?, maxOutputTokens? }`, and `timeoutMs` from 5,000 to 600,000. Provider and group settings are invalid on these entries. Model groups cannot reference external gateways in v1, including disabled routes. Core sends requests to the external gateway through the selected adapter and exposes no provider quota for these entries.

## Knowledge and historian defaults

Write `.md` files in global `knowledge/`, workspace `.hikoo/chronicle/`, or workspace `.hikoo/repo-knowledge/<repo-id>/`. YAML frontmatter may declare `source` (`manual`, `workspace`, or `echoes`) and string `createdAt`, plus `updatedAt`, `provider`, `topic`, `sessions`, or `tags`. Text remains readable when frontmatter is absent or the reader does not recognize it. Preserve extension fields and Markdown when editing known metadata.

Network routing, user tags, archive scope and notes, and historian writers preserve extensions on retained records. Publish edits atomically. The runtime observes open catalog resources, top-level config files, `echoes/sources.json`, `echoes/meta.json`, and Markdown under global `knowledge/`.

## MCP and combinations

A local server has `command`, optional `args`, `cwd`, `env`, and transport `stdio` (inferred when omitted). Remote servers have `type` equal to `http` or `sse`, an HTTP(S) URL without embedded credentials, and optional `headers`. Values in env and headers are literal strings or an object whose `$secret` equals `mcp/<file-id>/<exact-map-key>`. The binding stays public. Its value stays in the vault.

A combination contains a `name` and an `items` array. Each item carries `kind`, `id`, and optionally `version`. In v1 a nonempty version produces a run error. It remains readable for editing. Combinations contain leaves only.

Resolve each chosen leaf to `kind:targetId`, using its own ID as the default target. Merge matching digests and keep each source. Report both sources when configurations differ. For MCP, normalize the transport, URL, empty argument list and empty env or headers. Serialize effective configuration in compact UTF-8 JSON, sorting object keys by UTF-16 code units and preserving array order. Hash with SHA-256. Include literal config and public binding names. Resolution requires no credential lookup.

## Skill digest and runtime copy

Resolve a top-level Skill symlink to its root once. Walk relative slash-separated paths. Reject escaping internal links, cycles and special files. Omit `.git`, `.DS_Store`, `node_modules` and `__pycache__` at every depth. Follow permitted internal links and materialize regular bytes at their logical paths. Sort relative paths by unsigned UTF-8 bytes. For each file feed the following sequence to SHA-256, concatenated without delimiters.

1. Path byte length as an unsigned 64-bit big-endian integer.
2. Path UTF-8 bytes.
3. Content byte length in the same integer format.
4. Unmodified file bytes.

Represent the complete digest as lowercase hexadecimal. Empty directories contribute no bytes. Copy the selected files to a newly created `runs/<shortId>/skills/<targetId>/`. Compare the copied source bytes and the re-read destination digest with the digest selected for the run. Discard the run on failure. A successful run uses only the verified copy and its in-memory MCP configuration. The caller releases the run directory at session end.

## Identities

`identities/<id>.json` requires `specVersion`. `harness` is the bound installation ID. An omitted or empty `harness` leaves the identity pending setup. Optional fields include `name`, `description`, `tags`, `model`, `reasoningEffort`, `systemPrompt`, and `tools` (Skill, MCP or combination references). Unknown fields survive read/write, including extensions on retained tool references. A Harness also supplies a default identity without creating an identity file.

Execution permissions belong to project-group seats and secretary settings. Readers accept an older identity's `read-only`, `edits`, or `full-access` value for legacy fallback. Other values are ignored. Identity saves and copies remove `permissionMode` and `marketRecommendations.permissionMode`. The other market recommendations remain available for the Harness target, model, reasoning effort, gateway ID and protocol. Market identity exports strip both legacy permissions and `marketRecommendations`.

When `gateway` is present, `resolveIdentity` looks it up in `gateways/<id>.json`. `resolveIdentity(catalog, { identity } | { harness }, extra?)` returns `{ harness, identity?, gateway?, tools, options, issues }`. Through `extra`, callers can override `model`, `reasoningEffort` and `systemPrompt` and add tools to the identity's selection. `options.permissionMode` comes from a valid non-`inherit` value supplied in `extra.permissionMode`. A caller that needs the identity's prompt as well, such as a project group adding its team rules, composes the two itself. Resolution aggregates issues without looking up credentials or touching a CLI directory. `resolveTools` returns `{ tools, issues }` without throwing for invalid selections. An issue has `{ code, severity, details }`. `HARNESS_UNCONFIGURED` reports a pending identity and includes `details.recommendedTargetId` when available. The other errors are `HARNESS_NOT_FOUND`, `TOOL_NOT_FOUND`, `TOOL_VERSION_UNSUPPORTED`, `TOOL_CONFLICT`, `FIELD_INVALID`, `GATEWAY_NOT_FOUND`, `GATEWAY_GROUP_INVALID`, and `LOGIN_MODE_UNSUPPORTED`. Nonempty versions are reported even when the referenced tool is also missing.

## Workspace registration

`workspaces/<id>.json` requires `specVersion`, `name`, and absolute `rootPath`. Optional `description` and `tags` follow the common resource format. `createWorkspace(home, { id?, name, rootPath, repos, ownership? })` validates an existing directory and writes `.hikoo/workspace.json` before publishing the registration. It rejects existing IDs or workspace files. When no ID is provided, the normalized lowercase ASCII name supplies it. Names that cannot form a valid ID require an explicit ID. A failed create removes its own manifest and registration.

## Workspace directories

`.hikoo/workspace.json` contains `{ specVersion, id, name, repos: [{ id, path, defaultBranch? }], ownership? }`. Repositories use absolute paths to mounted sources or isolated copies. `managed` identifies a root allocated by Hikoo, and `in-place` identifies a registered source directory. Legacy manifests may omit ownership. `clonedPaths` records the location and source of each isolated copy. Workspace and registration IDs must match. Duplicate repo IDs are invalid.

`workspacePaths(root)` returns the root's `.hikoo` files, `messages/events.jsonl`, `messages/cursors.json`, `sessions/`, `harness/`, `runs/`, `tmp/`, `worktrees/` and `docs/`. `memberPaths`, `harnessPath` and `worktreePath` validate IDs before constructing member-specific paths. A member Harness directory is `.hikoo/harness/<memberId>/<targetId>/`; its worktree is `worktrees/<memberId>/<repoId>/`. `browserPath` selects `browsers/<identityId>/<browser>/` under the shared home. Default identities use the ordinary browser. `freezeTools` accepts an optional `runsDir`, otherwise using the shared home's `runs/`.

### Workspace services and ports

`.hikoo/workspace.json` may include `portRange: { start, end }` and `services`. The range is inclusive and requires integers with `1024 <= start <= end <= 65535`. The default allocation pool is 4100–4999. Existing workspace documents can omit both fields. Writers preserve unknown fields at the workspace, range, service, and port levels.

Declare up to 32 services. Each has a unique valid Hikoo `id` and a nonempty single-line `name` of up to 80 characters after trimming.

| Field | Value |
| --- | --- |
| `command` | A nonblank shell command of up to 2048 characters, or an array of 1–64 strings. The first array entry is a nonblank executable without control characters. Neither form accepts NUL. |
| `cwd` | A normalized slash-separated path inside the workspace. An empty or omitted value selects the root. |
| `env` | Up to 64 non-sensitive variables. Each key matches `[A-Za-z_][A-Za-z0-9_]{0,63}`. Each value is a string of up to 4096 characters without NUL. |
| `port` | Optional object with an integer `preferred` port from 1024 through 65535, an `envVar` using the same rules as an `env` key, and a `protocol` of `http`, `https`, or `tcp`. Defaults are `PORT` and `http`. If the preferred port is in use, the runtime chooses an available port from the pool. |
| `urlTemplate` | Up to 512 characters without control characters, starting with `http://`, `https://`, or `tcp://`. The default URL uses the protocol and `127.0.0.1:{port}`. The runtime replaces each `{port}` with the allocated port. |
| `healthPath` | Up to 256 characters, starting with `/`, without whitespace or control characters. HTTP and HTTPS services use this path when supplied. Otherwise readiness uses a TCP connection. |
| `autoStart` | Boolean, default `false`. Active project groups can start these services when starting a member. |

Keys reserved in both `env` and `port.envVar`, regardless of case, are `HIKOO_WORKSPACE_ID`, `HIKOO_SERVICE_ID`, `HIKOO_MEMBER_KEY`, `HIKOO_DAEMON_TOKEN`, `ELECTRON_RUN_AS_NODE`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, and `NODE_OPTIONS`. Runtime process state and leases are kept outside the open workspace document.

## Project groups (internal)

Only a workspace with `.hikoo/group.json` is a project group. The file requires `{ specVersion, name, leadMemberId, members, rules }`, with optional `sharedTools`. Each member requires `{ id, name, role }`, exactly one of `identity` or `harness`, and optional relative `cwd` (default `.`). The cwd stays within the workspace. Member IDs are unique and the lead must be present. Shared tool selections use the same resolution rules as identity tools. Removing a member leaves its Harness directory and worktrees for explicit workspace cleanup.

Seats and secretary configurations accept optional `permissionMode` values of `inherit`, `read-only`, `edits`, and `full-access`. Explicit `inherit` selects the engine default. If omitted, the runtime checks the current binding's legacy permission, then the original binding if a fallback is active. The engine default applies when neither identity has a legacy permission.

The workspace, group, session-index and cursor writers validate before writing a same-directory temporary file and atomically renaming it. Missing optional files return `undefined`; absent cursors return `{}`. Other errors propagate.

## Group-chat events (internal)

`messages/events.jsonl` contains one event per line. Each event has a positive safe-integer `seq`, unique nonempty `id`, ISO `ts`, and `type`. Sequences increase; append requires the next sequence. A `message` adds `{ from, text, mentions, rootUserMessageId, handledMessageId? }`; `from` is `user`, `system`, or a member ID, and user messages are their own root. An `ack` adds `{ from, messageId }`. A `delivery` adds `{ messageId, to, status, auto, reason? }`; status is `queued`, `delivered`, `unverified`, or `failed`, with the latest event determining a recipient's current state.

The project-group service is the sole serialized writer. `readEvents(file, afterSeq?)` returns later events and ignores a truncated final JSON line; invalid complete lines and invalid event contracts are errors. Append discards only an incomplete tail before writing the next event. `messages/cursors.json` maps member IDs to nonnegative safe-integer last-read sequences. Advancing cursors and delivery rules belong to the project-group service.

## Session indexes

`sessions/<memberId>.json` contains `{ specVersion, current, records }`. Each record has `{ id, identity | harness, harnessId, targetId, harnessDir, nativeSessionId, createdAt }`. Exactly one identity reference is recorded, matching the configuration at creation. `harnessDir` is absolute. Record IDs are unique and `current` refers to a record. Multiple native sessions can coexist for one member. Resume uses that record's original location; a removed location must never silently create a replacement session. Runtime ownership and credentials are not stored here.

## License

This specification text is licensed under [CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/). [The schema](schema.json) and [the conformance examples](examples.json) are licensed under Apache-2.0, like the rest of this package.
