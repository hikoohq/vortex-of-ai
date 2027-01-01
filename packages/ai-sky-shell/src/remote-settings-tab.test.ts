import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, createElement, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  REMOTE_ENV_TASKS_CHANGED_EVENT,
  REMOTE_TARGETS_CHANGED_EVENT,
  RUNTIME_ACTIVITY_CHANGED_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  type RemoteDeviceStatus,
  type RemoteEnvTaskSummary,
  type RemoteGatewayStatus,
  type RemotePairingResult,
  type RemoteTargetsListResult,
  type RuntimeActivityStatus,
  type ShellCapabilities,
  type ShellRuntimeChanged,
  type ShellRuntimeState,
  type UiBridge,
  type UiPreferences,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "@hikoo-core/ai-weaver-ui";
import { PaperToastProvider, UiBridgeProvider } from "@hikoo-core/ai-weaver-ui/react";
import {
  flushMicrotasks,
  getReactProps,
  loadFeedbackUi,
  withFakeDom,
} from "./test/feedback-ui-fixture.js";

interface LoadedRemoteModule {
  RemoteSettingsTab: ComponentType<{ active: boolean }>;
  RuntimeSwitcherControl: ComponentType<{
    renderBannerPortal?: (banner: ReactNode) => ReactNode;
    onOpenRemoteSettings: () => void;
    onRuntimeSwitched?: (state: ShellRuntimeChanged) => void;
    onRuntimeStateChange?: (state: ShellRuntimeState) => void;
  }>;
  SingleNodeScopeBar: ComponentType<{
    runtimeState: ShellRuntimeState | null;
    className?: string;
    onOpenChange?: (open: boolean) => void;
  }>;
  inspectPairingCodeMutualFlag: (rawInput: string) => "unknown" | "one-way" | "mutual";
  McpSecretsSection: ComponentType<{
    scopeKey?: string;
    groups: readonly {
      mcpId: string;
      mcpName: string;
      transport: string;
      referencedBy: readonly { id: string; name: string }[];
      secretRefs: readonly { key: string; scope: "env" | "header"; secretRef: string }[];
    }[];
    configuredByRef: Readonly<Record<string, boolean>>;
    loading: boolean;
    onSaveSecret: (mcpId: string, key: string, value: string) => Promise<void>;
    onDeleteSecret: (mcpId: string, key: string) => Promise<void>;
  }>;
  FeedbackView: ComponentType<{
    active: boolean;
    lastOriginPageId: string;
    draftRef: { current: unknown };
    prefill: null;
    onConsumePrefill: () => void;
    onRecapturePreviousPage: () => Promise<void>;
    onReturnPreviousPage?: () => void;
    variant?: "page" | "modal";
  }>;
  registerSkyI18n: () => void;
}

let loadedPromise: Promise<LoadedRemoteModule> | undefined;

function loadRemoteModule(): Promise<LoadedRemoteModule> {
  if (loadedPromise) return loadedPromise;
  loadedPromise = loadFeedbackUi<LoadedRemoteModule>(
    'export { RemoteSettingsTab } from "./RemoteSettingsTab.tsx";\n' +
      'export { RuntimeSwitcherControl, SingleNodeScopeBar, inspectPairingCodeMutualFlag } from "./RuntimeSwitcherControl.tsx";\n' +
      'export { McpSecretsSection } from "./McpSecretsSection.tsx";\n' +
      'export { FeedbackView } from "./FeedbackView.tsx";',
  );
  return loadedPromise;
}

function makeRemoteBridge(options: {
  locale?: "zh-CN" | "en";
  capabilities?: Partial<ShellCapabilities>;
  status?: Partial<RemoteGatewayStatus>;
  devices?: RemoteDeviceStatus[];
  envTasks?: RemoteEnvTaskSummary[];
  targetsResult?: RemoteTargetsListResult;
  runtimeState?: ShellRuntimeState;
  onRuntimeSwitch?: (target: string) => Promise<unknown> | unknown;
  onRuntimeCancelSwitch?: () => Promise<unknown> | unknown;
  onRuntimePair?: (code: string, params: Record<string, unknown>) => Promise<unknown> | unknown;
  onRuntimeOpenWindow?: (target: string) => Promise<unknown> | unknown;
  onConfigGet?: () => Promise<RemoteGatewayStatus> | RemoteGatewayStatus;
  onConfigUpdate?: (patch: Record<string, unknown>) => Promise<RemoteGatewayStatus> | RemoteGatewayStatus;
  onEnvInterrupt?: (runId: string) => Promise<unknown> | unknown;
  onForceReleaseLease?: (deviceId: string) => Promise<unknown> | unknown;
} = {}) {
  const caps: ShellCapabilities = {
    container: "electron",
    runtimeLocation: "local",
    nativeWindowControls: true,
    nativeFileDialog: true,
    nativeDirectoryTarget: true,
    nativePreviewView: true,
    powerSaveBlocker: true,
    ...options.capabilities,
  };
  let status: RemoteGatewayStatus = {
    enabled: false,
    allowSecretReveal: false,
    osSandboxSupported: true,
    hostId: "hk_host_0000000000000000000000000000000a",
    hostSigningPublicKey: "ed25519-pub-a",
    hostAlias: "Studio Mac",
    listenHost: "0.0.0.0",
    port: 19730,
    privateNet: [],
    relayState: "unconfigured",
    mdnsActive: false,
    endpoints: { lan: ["ws://192.168.1.20:19730/hikoo/v1"], privateNet: [] },
    ...options.status,
  };
  let devices: RemoteDeviceStatus[] = options.devices ?? [];
  let envTasks: RemoteEnvTaskSummary[] = options.envTasks ?? [];
  let targetsResult: RemoteTargetsListResult = options.targetsResult ?? {
    targets: [],
    probedAt: "2026-12-25T10:00:00.000Z",
    sandbox: { supported: status.osSandboxSupported },
  };
  const activity: RuntimeActivityStatus = {
    hasActiveWork: false,
    activeSessions: 0,
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
  const defaultActiveTarget: ShellRuntimeState["activeTarget"] = {
    kind: caps.runtimeLocation,
    hostId: caps.runtimeLocation === "local" ? "local" : status.hostId,
    hostAlias: caps.runtimeLocation === "local" ? "Local" : status.hostAlias,
    platform: "darwin",
    status: "connected",
    tier: caps.runtimeLocation === "remote" ? "lan" : undefined,
  };
  let runtimeState: ShellRuntimeState = options.runtimeState ?? {
    activeTarget: defaultActiveTarget,
    capabilities: caps,
    selectedNodeIds: [defaultActiveTarget.hostId],
    selectedTargets: [defaultActiveTarget],
    multiViewMode: "merged",
    boundNodes: [
      {
        hostId: "hk_host_0000000000000000000000000000000a",
        hostAlias: "Studio Mac",
        hostSigningPublicKey: "ed25519-pub-a",
        deviceId: "hk_dev_00000000000000000000000000000001",
        endpoints: { lan: ["ws://192.168.1.20:19730/hikoo/v1"], privateNet: [] },
        pairedAt: "2026-12-25T09:00:00.000Z",
      },
      {
        hostId: "hk_host_0000000000000000000000000000000b",
        hostAlias: "Cloud Node B",
        hostSigningPublicKey: "ed25519-pub-b",
        deviceId: "hk_dev_00000000000000000000000000000001",
        endpoints: { lan: [], privateNet: [], relayUrl: "https://relay.example.com" },
        pairedAt: "2026-12-25T09:10:00.000Z",
      },
    ],
  };
  let prefs: UiPreferences = { ...DEFAULT_UI_PREFERENCES, locale: options.locale ?? "zh-CN" };
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const bridge: UiBridge = {
    platform: "darwin",
    nodeId: runtimeState.activeTarget.hostId,
    getShellCapabilities: async () => caps,
    invoke: async <T,>(method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "shell.runtime.getState") return runtimeState as T;
      if (method === "shell.runtime.switch") {
        const target = String(params.target ?? "local");
        if (options.onRuntimeSwitch) return (await options.onRuntimeSwitch(target)) as T;
        runtimeState = {
          ...runtimeState,
          activeTarget:
            target === "local"
              ? { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" }
              : {
                  kind: "remote",
                  hostId: target,
                  hostAlias:
                    runtimeState.boundNodes.find((n) => n.hostId === target)?.hostAlias ?? target,
                  platform: "darwin",
                  status: "connected",
                  tier: "lan",
                },
        };
        return runtimeState as T;
      }
      if (method === "shell.runtime.cancelSwitch") {
        if (options.onRuntimeCancelSwitch) return (await options.onRuntimeCancelSwitch()) as T;
        return { ok: true } as T;
      }
      if (method === "shell.runtime.pair") {
        const code = String(params.code ?? "");
        if (options.onRuntimePair) return (await options.onRuntimePair(code, params)) as T;
        return {
          ...runtimeState,
          mutualResult: { requested: Boolean(params.mutual), completed: Boolean(params.mutual) },
        } as T;
      }
      if (method === "shell.runtime.setSelection") {
        const nodeIds = Array.isArray(params.nodeIds) ? params.nodeIds.map(String) : runtimeState.selectedNodeIds;
        const primaryNodeId = typeof params.primaryNodeId === "string" ? params.primaryNodeId : nodeIds[0] ?? "local";
        const multiViewMode = params.multiViewMode === "overview" ? "overview" : "merged";
        const targets = nodeIds.map((id) =>
          id === "local"
            ? { kind: "local" as const, hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" as const }
            : {
                kind: "remote" as const,
                hostId: id,
                hostAlias: runtimeState.boundNodes.find((n) => n.hostId === id)?.hostAlias ?? id,
                platform: "darwin",
                status: "connected" as const,
                tier: "lan" as const,
              },
        );
        runtimeState = {
          ...runtimeState,
          activeTarget: targets.find((t) => t.hostId === primaryNodeId) ?? targets[0]!,
          selectedNodeIds: nodeIds,
          selectedTargets: targets,
          multiViewMode,
        };
        return runtimeState as T;
      }
      if (method === "shell.runtime.setViewMode") {
        const multiViewMode = params.multiViewMode === "overview" ? "overview" : "merged";
        runtimeState = { ...runtimeState, multiViewMode };
        return runtimeState as T;
      }
      if (method === "shell.runtime.openWindow") {
        if (options.onRuntimeOpenWindow) return (await options.onRuntimeOpenWindow(String(params.target ?? ""))) as T;
        return true as T;
      }
      if (method === "shell.runtime.retry") return { ok: true } as T;
      if (method === "shell.runtime.remove") {
        const hostId = String(params.hostId ?? "");
        runtimeState = {
          ...runtimeState,
          boundNodes: runtimeState.boundNodes.filter((n) => n.hostId !== hostId),
        };
        return { ok: true } as T;
      }
      if (method === "shell.runtime.openPairing") return { ok: true } as T;
      if (method === "shell.feedback.status") {
        return { configured: false, mode: "offline" } as T;
      }
      if (method === "shell.feedback.diagnostics") {
        return {
          app: { name: "Hikoo", version: "1.0.0" },
          environment: {
            os: "macos",
            os_version: "24.0.0",
            arch: "arm64",
            electron_version: "45.5.0",
            node_version: "24.1.0",
            locale: prefs.locale,
            theme: "day",
            window_frame: "book",
          },
          origin_page_id: "catalog",
          plugins: [],
          collected_at: "2026-12-25T10:00:00.000Z",
        } as T;
      }
      if (method === "throne.call") {
        const inner = String(params.method ?? "");
        const innerParams = (params.params ?? {}) as Record<string, unknown>;
        if (inner === "remote.config.get") {
          return (options.onConfigGet ? await options.onConfigGet() : status) as T;
        }
        if (inner === "remote.config.update") {
          if (options.onConfigUpdate) return (await options.onConfigUpdate(innerParams)) as T;
          const nextNotes =
            innerParams.deviceNotes && typeof innerParams.deviceNotes === "object"
              ? { ...(status.deviceNotes ?? {}) }
              : status.deviceNotes;
          if (innerParams.deviceNotes && typeof innerParams.deviceNotes === "object" && nextNotes) {
            for (const [k, v] of Object.entries(innerParams.deviceNotes as Record<string, string | null>)) {
              if (v === null) delete nextNotes[k];
              else nextNotes[k] = v;
            }
          }
          const { deviceNotes: _dn, storageRoot: rawRoot, ...restPatch } = innerParams;
          status = {
            ...status,
            ...(restPatch as Partial<RemoteGatewayStatus>),
            ...(rawRoot === null ? { storageRoot: undefined } : typeof rawRoot === "string" ? { storageRoot: rawRoot } : {}),
            ...(nextNotes ? { deviceNotes: nextNotes } : {}),
          };
          return status as T;
        }
        if (inner === "remote.env.listActive") return envTasks as T;
        if (inner === "remote.env.interrupt") {
          const runId = String(innerParams.runId ?? "");
          if (options.onEnvInterrupt) return (await options.onEnvInterrupt(runId)) as T;
          envTasks = envTasks.filter((t) => t.runId !== runId);
          return { interrupted: true } as T;
        }
        if (inner === "remote.targets.list") return targetsResult as T;
        if (inner === "remote.leases.forceRelease") {
          const deviceId = String(innerParams.deviceId ?? "");
          if (options.onForceReleaseLease) return (await options.onForceReleaseLease(deviceId)) as T;
          targetsResult = {
            ...targetsResult,
            targets: targetsResult.targets.map((t) => (t.id === deviceId ? { ...t, lease: undefined } : t)),
          };
          return { released: true } as T;
        }
        if (inner === "remote.devices.list") return devices as T;
        if (inner === "remote.devices.revoke") {
          const id = String(innerParams.deviceId ?? "");
          devices = devices.filter((d) => d.deviceId !== id);
          return { ok: true } as T;
        }
        if (inner === "remote.pairing.create") {
          const res: RemotePairingResult = {
            code: "HIKOO1-TESTPAIRCODE0001",
            qrSvg: "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 10'></svg>",
            expiresAt: Date.now() + 180_000,
          };
          return res as T;
        }
        if (inner === "remote.pairing.cancel") return { ok: true } as T;
        if (inner === "activity.status") return activity as T;
      }
      return {} as T;
    },
    onEvent: (topic, fn) => {
      let set = listeners.get(topic);
      if (!set) {
        set = new Set();
        listeners.set(topic, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
      };
    },
    getPreferences: async () => prefs,
    setPreferences: async (patch) => {
      prefs = { ...prefs, ...patch };
      return prefs;
    },
    onPreferencesChange: () => () => {},
  };

  return {
    bridge,
    calls,
    setStatus: (next: RemoteGatewayStatus) => {
      status = next;
    },
    setRuntimeState: (next: ShellRuntimeState) => {
      runtimeState = next;
    },
    emit: (topic: string, payload: unknown) => {
      for (const fn of listeners.get(topic) ?? []) fn(payload);
    },
  };
}

describe("RemoteSettingsTab unified remote gateway & security policy UI", () => {
  it("keeps gateway & allowSecretReveal off by default, supports pairing/revocation/validation, and reacts to runtime activity", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls, emit } = makeRemoteBridge({
          devices: [
            {
              deviceId: "hk_dev_00000000000000000000000000000002",
              deviceName: "iPhone 16 Pro",
              deviceSigningPublicKey: "ed25519-pub-iphone",
              pairedAt: "2026-12-25T08:00:00.000Z",
              lastSeenAt: "2026-12-25T09:30:00.000Z",
              activeTier: "lan",
            },
          ],
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RemoteSettingsTab, { active: true }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const gatewayToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-gateway-toggle")[0]!;
          const secretToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-allow-secret-reveal")[0]!;
          assert.equal(gatewayToggle.checked, false);
          assert.equal(secretToggle.checked, false);
          assert.equal(secretToggle.disabled, false, "local node may toggle allowSecretReveal");
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-create").length, 0);

          // Enable gateway & allowSecretReveal locally
          await act(async () => {
            (getReactProps(gatewayToggle)?.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
            await flushMicrotasks(8);
          });
          await act(async () => {
            (getReactProps(secretToggle)?.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
            await flushMicrotasks(8);
          });
          assert.equal(
            calls.some((c) => c.method === "throne.call" && c.params.method === "remote.config.update" && (c.params.params as Record<string, unknown>).allowSecretReveal === true),
            true,
          );

          // Generate 3-min pairing QR and cancel it
          const pairBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-create")[0]!;
          assert.ok(pairBtn);
          await act(async () => {
            (getReactProps(pairBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.ok(
            container.textContent.includes("HIKOO1-TESTPAIRCODE0001") ||
              container.findAll((el) => el.value === "HIKOO1-TESTPAIRCODE0001").length === 1,
          );
          const cancelBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-cancel")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(calls.some((c) => c.method === "throne.call" && c.params.method === "remote.pairing.cancel"), true);

          // Validation negative case: invalid port must not issue remote.config.update
          const beforeUpdateCount = calls.filter((c) => c.method === "throne.call" && c.params.method === "remote.config.update").length;
          const portInput = container.findAll((el) => el.getAttribute("data-field") === "remote-port")[0]!;
          await act(async () => {
            (getReactProps(portInput)?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "99999" } });
          });
          const saveBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-save-config")[0]!;
          await act(async () => {
            (getReactProps(saveBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.equal(
            calls.filter((c) => c.method === "throne.call" && c.params.method === "remote.config.update").length,
            beforeUpdateCount,
            "invalid port must block remote.config.update locally",
          );

          // Two-step device revocation
          const revokeBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-device-revoke")[0]!;
          await act(async () => {
            (getReactProps(revokeBtn)?.onClick as () => void)();
          });
          const confirmRevoke = container.findAll((el) => el.getAttribute("data-action") === "remote-device-revoke-confirm")[0]!;
          assert.ok(confirmRevoke);
          await act(async () => {
            (getReactProps(confirmRevoke)?.onClick as () => void)();
            await flushMicrotasks(10);
          });
          assert.equal(
            calls.some((c) => c.method === "throne.call" && c.params.method === "remote.devices.revoke"),
            true,
          );

          // Prevent-sleep toggle + live runtime activity event
          const sleepToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-prevent-sleep-toggle")[0]!;
          await act(async () => {
            (getReactProps(sleepToggle)?.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
            await flushMicrotasks(6);
          });
          await act(async () => {
            emit(RUNTIME_ACTIVITY_CHANGED_EVENT, {
              hasActiveWork: true,
              activeSessions: 2,
              updatedAt: "2026-12-25T10:05:00.000Z",
            });
            await flushMicrotasks(4);
          });
          assert.match(container.textContent, /防休眠生效中（2 活跃）/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("UX-4: locks remote self-escalation with visible lock indicators, hides prevent-sleep & raw IDs outside details", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("en");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          locale: "en",
          capabilities: {
            container: "web",
            runtimeLocation: "remote",
            nativeWindowControls: false,
            nativeFileDialog: false,
            nativePreviewView: false,
            powerSaveBlocker: false,
          },
          status: {
            enabled: true,
            allowSecretReveal: false,
            endpoints: { lan: [], privateNet: [] },
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RemoteSettingsTab, { active: true }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const gatewayToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-gateway-toggle")[0]!;
          const secretToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-allow-secret-reveal")[0]!;
          assert.equal(gatewayToggle.disabled, true, "remote client must not disable gateway and lock itself out");
          assert.equal(secretToggle.disabled, true, "remote client must not self-escalate allowSecretReveal from false -> true");
          assert.equal(
            container.findAll((el) => el.hasAttribute("data-remote-locked")).length,
            2,
            "both remote-locked toggles must display explicit lock indicators",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-setting-row") === "remotePreventSleep").length,
            0,
            "web container without powerSaveBlocker must hide prevent-sleep row",
          );
          // Enabled gateway with no LAN endpoints must NOT tell user to enable gateway first
          assert.equal(container.textContent.includes("detected automatically once enabled"), false);
          assert.doesNotMatch(container.textContent, /[\u4e00-\u9fff]/, "English RemoteSettingsTab must leak zero CJK");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("BULL-1: switching runtime node while tab is hidden clears Node A inputs and blocks stale save against Node B", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const statusA: RemoteGatewayStatus = {
          enabled: true,
          allowSecretReveal: false,
          osSandboxSupported: true,
          hostId: "hk_host_0000000000000000000000000000000a",
          hostSigningPublicKey: "pub-a",
          hostAlias: "Node A Studio",
          listenHost: "0.0.0.0",
          port: 19731,
          privateNet: ["ws://10.0.0.1:19731/hikoo/v1"],
          relayState: "connected",
          mdnsActive: false,
          endpoints: { lan: [], privateNet: ["ws://10.0.0.1:19731/hikoo/v1"] },
        };
        const statusB: RemoteGatewayStatus = {
          enabled: true,
          allowSecretReveal: false,
          osSandboxSupported: true,
          hostId: "hk_host_0000000000000000000000000000000b",
          hostSigningPublicKey: "pub-b",
          hostAlias: "Node B Cloud",
          listenHost: "127.0.0.1",
          port: 19888,
          privateNet: [],
          relayState: "connected",
          mdnsActive: false,
          endpoints: { lan: [], privateNet: [] },
        };
        let activeNode: "A" | "B" = "A";
        let releaseConfigB: (() => void) | null = null;
        const postedUpdates: Array<{ node: "A" | "B"; patch: Record<string, unknown> }> = [];

        const { bridge, emit } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "remote", nativeFileDialog: false },
          status: statusA,
          onConfigGet: () => {
            if (activeNode === "A") return statusA;
            return new Promise<RemoteGatewayStatus>((resolve) => {
              releaseConfigB = () => resolve(statusB);
            });
          },
          onConfigUpdate: (patch) => {
            postedUpdates.push({ node: activeNode, patch });
            return activeNode === "A" ? { ...statusA, ...patch } : { ...statusB, ...patch };
          },
        });

        const root = createRoot(container as unknown as Element);
        try {
          // 1. Open tab on Node A and verify Node A's alias/port hydrate
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-field") === "remote-alias")[0]!.value, "Node A Studio");

          // 2. Hide tab (user switches to another Settings sub-tab)
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: false })),
              }),
            );
            await flushMicrotasks(6);
          });

          // 3. Switch runtime from Node A -> Node B while tab is hidden
          activeNode = "B";
          await act(async () => {
            emit(SHELL_RUNTIME_CHANGED_EVENT, {
              activeTarget: {
                kind: "remote",
                hostId: statusB.hostId,
                hostAlias: statusB.hostAlias,
                platform: "linux",
                status: "connected",
                tier: "relay",
              },
              capabilities: {
                container: "electron",
                runtimeLocation: "remote",
                nativeWindowControls: true,
                nativeFileDialog: false,
                nativeDirectoryTarget: false,
                nativePreviewView: false,
                powerSaveBlocker: true,
              },
            });
            await flushMicrotasks(6);
          });

          // 4. Re-open tab on Node B BEFORE Node B config resolves -> inputs cleared & Save disabled!
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(6);
          });
          const aliasFieldPending = container.findAll((el) => el.getAttribute("data-field") === "remote-alias")[0]!;
          const saveBtnPending = container.findAll((el) => el.getAttribute("data-action") === "remote-save-config")[0]!;
          assert.equal(aliasFieldPending.value, "", "Node A alias must be wiped immediately on node switch");
          assert.equal(saveBtnPending.disabled, true, "Save button must stay disabled until Node B hydrates");

          // Clicking Save while hydrating must post ZERO updates
          await act(async () => {
            (getReactProps(saveBtnPending)?.onClick as () => void)?.();
            await flushMicrotasks(6);
          });
          assert.equal(postedUpdates.length, 0);

          // 5. Release Node B config -> Node B's alias & port hydrate cleanly, Save posts Node B values ONLY
          await act(async () => {
            releaseConfigB?.();
            await flushMicrotasks(10);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-field") === "remote-alias")[0]!.value, "Node B Cloud");
          assert.equal(container.findAll((el) => el.getAttribute("data-field") === "remote-port")[0]!.value, "19888");
          const saveBtnReady = container.findAll((el) => el.getAttribute("data-action") === "remote-save-config")[0]!;
          assert.equal(saveBtnReady.disabled, false);
          await act(async () => {
            (getReactProps(saveBtnReady)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(postedUpdates.length, 1);
          assert.equal(postedUpdates[0]?.node, "B");
          assert.equal(postedUpdates[0]?.patch.hostAlias, "Node B Cloud");
          assert.equal(postedUpdates[0]?.patch.port, 19888);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("RuntimeSwitcherControl topbar capsule, mid-probe cancel & recovery banner", () => {
  it("cancels in-flight remote switch cleanly with zero stale state and recovers from 4403 revocation in one click", async () => {
    const { RuntimeSwitcherControl } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        const banner = document.createElement("div");
        document.body.appendChild(banner);
        let rejectSlowSwitch: ((err: Error) => void) | null = null;
        const switchTargets: string[] = [];
        const switchedEvents: ShellRuntimeChanged[] = [];

        const { bridge, emit, setRuntimeState } = makeRemoteBridge({
          onRuntimeSwitch: (target) => {
            switchTargets.push(target);
            if (target === "hk_host_0000000000000000000000000000000a") {
              return new Promise((_, reject) => {
                rejectSlowSwitch = reject;
              });
            }
            return { ok: true };
          },
        });

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, {
                    renderBannerPortal: (node) => createPortal(node, banner as unknown as Element),
                    onOpenRemoteSettings: () => {},
                    onRuntimeSwitched: (s) => switchedEvents.push(s),
                  }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          assert.ok(pill);
          assert.match(pill.textContent, /本机/);
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });

          const remoteBtn = document.body.findAll((el) => el.getAttribute("data-runtime-option") === "hk_host_0000000000000000000000000000000a")[0]!;
          assert.ok(remoteBtn);
          await act(async () => {
            (getReactProps(remoteBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const cancelBtn = document.body.findAll((el) => el.getAttribute("data-action") === "cancel-runtime-switch")[0]!;
          assert.ok(cancelBtn, "expected cancel-runtime-switch button while probing");

          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(switchTargets, ["hk_host_0000000000000000000000000000000a", "local"]);
          await act(async () => {
            rejectSlowSwitch?.(new Error("stale probe timeout"));
            await flushMicrotasks(6);
          });
          assert.equal(document.body.textContent.includes("stale probe timeout"), false, "canceled probe error must not pollute UI");

          const revokedPayload = {
            activeTarget: {
              kind: "remote" as const,
              hostId: "hk_host_0000000000000000000000000000000a",
              hostAlias: "Studio Mac",
              platform: "darwin",
              status: "revoked" as const,
              errorCode: "MOBILE_DEVICE_REVOKED",
            },
            capabilities: {
              container: "electron" as const,
              runtimeLocation: "remote" as const,
              nativeWindowControls: true,
              nativeFileDialog: false,
              nativeDirectoryTarget: false,
              nativePreviewView: false,
              powerSaveBlocker: false,
            },
          };
          setRuntimeState({
            ...revokedPayload,
            boundNodes: [],
            selectedNodeIds: [revokedPayload.activeTarget.hostId],
            selectedTargets: [revokedPayload.activeTarget],
            multiViewMode: "merged",
          });
          await act(async () => {
            emit(SHELL_RUNTIME_CHANGED_EVENT, revokedPayload);
            await flushMicrotasks(8);
          });
          assert.equal(switchedEvents.length, 1);
          const recoveryBanner = banner.findAll((el) => el.hasAttribute("data-runtime-recovery-banner"))[0]!;
          assert.ok(recoveryBanner, "revoked remote node must mount recovery banner");
          assert.match(recoveryBanner.textContent, /踢下线解绑/);

          const backLocalBtn = recoveryBanner.findAll((el) => el.getAttribute("data-action") === "runtime-switch-back-local")[0]!;
          assert.ok(backLocalBtn);
          await act(async () => {
            (getReactProps(backLocalBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.equal(switchTargets.at(-1), "local");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("BULL-4 & BEAR-7: cancelling remote A -> B preserves remote Node A on Electron and calls cancelSwitch on Web", async () => {
    const { RuntimeSwitcherControl } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      // 1. Electron on remote Node A switching to remote Node B -> Cancel keeps Node A (NOT local!)
      await withFakeDom(async ({ document, container }) => {
        const banner = document.createElement("div");
        document.body.appendChild(banner);
        const switchTargets: string[] = [];
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "remote", nativeFileDialog: false },
          onRuntimeSwitch: (target) => {
            switchTargets.push(target);
            if (target === "hk_host_0000000000000000000000000000000b") {
              return new Promise(() => {});
            }
            return { ok: true };
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, {
                    renderBannerPortal: (node) => createPortal(node, banner as unknown as Element),
                    onOpenRemoteSettings: () => {},
                  }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const nodeBBtn = document.body.findAll((el) => el.getAttribute("data-runtime-option") === "hk_host_0000000000000000000000000000000b")[0]!;
          await act(async () => {
            (getReactProps(nodeBBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const cancelBtn = document.body.findAll((el) => el.getAttribute("data-action") === "cancel-runtime-switch")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(switchTargets, [
            "hk_host_0000000000000000000000000000000b",
            "hk_host_0000000000000000000000000000000a",
          ]);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 2. Web container switching A -> B -> Cancel invokes shell.runtime.cancelSwitch
      await withFakeDom(async ({ document, container }) => {
        const banner = document.createElement("div");
        document.body.appendChild(banner);
        let cancelCalled = 0;
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote", nativeFileDialog: false },
          onRuntimeSwitch: () => new Promise(() => {}),
          onRuntimeCancelSwitch: () => {
            cancelCalled += 1;
            return { ok: true };
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, {
                    renderBannerPortal: (node) => createPortal(node, banner as unknown as Element),
                    onOpenRemoteSettings: () => {},
                  }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });
          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const nodeBBtn = document.body.findAll((el) => el.getAttribute("data-runtime-option") === "hk_host_0000000000000000000000000000000b")[0]!;
          await act(async () => {
            (getReactProps(nodeBBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const cancelBtn = document.body.findAll((el) => el.getAttribute("data-action") === "cancel-runtime-switch")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.equal(cancelCalled, 1);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("BULL-13: FeedbackView hides host local image picker and zip export buttons when nativeFileDialog is false", async () => {
    const { FeedbackView } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: {
            container: "electron",
            runtimeLocation: "remote",
            nativeFileDialog: false,
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(FeedbackView, {
                    active: true,
                    lastOriginPageId: "catalog",
                    draftRef: { current: null },
                    prefill: null,
                    onConsumePrefill: () => {},
                    onRecapturePreviousPage: async () => {},
                    onReturnPreviousPage: () => {},
                  }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const text = container.textContent;
          assert.equal(text.includes("添加本地图片"), false, "remote mode must hide local image picker button");
          assert.equal(text.includes("导出本地反馈包"), false, "remote mode must hide local zip export button");
          assert.match(text, /远程访问模式下不支持导出本地压缩包/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});

describe("Wave 2 mutual pairing opt-in UI, multi-select runtime switcher & SingleNodeScopeBar", () => {
  const encodeCode = (payload: Record<string, unknown>) =>
    `HIKOO1-${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;

  it("inspectPairingCodeMutualFlag detects one-way vs mutual codes and RemoteSettingsTab defaults allowMutual OFF", async () => {
    const { RemoteSettingsTab, inspectPairingCodeMutualFlag } = await loadRemoteModule();
    assert.equal(inspectPairingCodeMutualFlag(""), "unknown");
    assert.equal(inspectPairingCodeMutualFlag("bad-code"), "unknown");
    assert.equal(inspectPairingCodeMutualFlag(encodeCode({ v: 1, hid: "hk_host_a" })), "one-way");
    assert.equal(inspectPairingCodeMutualFlag(encodeCode({ v: 1, hid: "hk_host_a", mutual: true })), "mutual");

    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });

          const mutualCheckbox = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-allow-mutual")[0]!;
          assert.ok(mutualCheckbox, "local desktop should render mutual pairing opt-in checkbox");
          assert.equal(mutualCheckbox.checked, false, "mutual pairing must default OFF");

          // Default generate sends empty params (no allowMutual).
          const genBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-create")[0]!;
          await act(async () => {
            (getReactProps(genBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          const firstCreate = calls.filter((c) => c.method === "throne.call" && c.params.method === "remote.pairing.create")[0];
          assert.deepEqual(firstCreate?.params.params, {});
          assert.match(container.textContent, /仅单向访问/);

          // Checking allowMutual passes { allowMutual: true }.
          await act(async () => {
            (getReactProps(mutualCheckbox)?.onChange as (ev: { target: { checked: boolean } }) => void)({
              target: { checked: true },
            });
            await flushMicrotasks(4);
          });
          await act(async () => {
            (getReactProps(genBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          const secondCreate = calls.filter((c) => c.method === "throne.call" && c.params.method === "remote.pairing.create")[1];
          assert.deepEqual(secondCreate?.params.params, { allowMutual: true });
          assert.match(container.textContent, /允许双向互连/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // Thin Web container MUST NOT render mutual pairing opt-in checkbox.
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote" },
          status: { enabled: true },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-allow-mutual").length,
            0,
            "thin web shell must not render mutual opt-in checkbox",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("RuntimeSwitcherControl supports multi-select checkboxes, view mode toggle, openWindow, one-way lock, and SingleNodeScopeBar", async () => {
    const { RuntimeSwitcherControl, SingleNodeScopeBar } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ document, container }) => {
        let openedSettings = 0;
        const { bridge, calls } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          onRuntimePair: () => {
            const err = new Error("Enable access on the runtime node.") as Error & {
              code: string;
              details: { code: string };
            };
            err.code = "FAILED_PRECONDITION";
            err.details = { code: "MOBILE_GATEWAY_DISABLED" };
            throw err;
          },
        });
        let latestState: ShellRuntimeState | null = null;
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, {
                    onOpenRemoteSettings: () => {
                      openedSettings += 1;
                    },
                    onRuntimeStateChange: (s) => {
                      latestState = s;
                    },
                  }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });

          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });

          // Toggle remote Node A checkbox -> multi-select 2 nodes!
          const nodeACheck = document.body.findAll(
            (el) =>
              el.getAttribute("data-action") === "runtime-select-toggle" &&
              el.getAttribute("data-node-id") === "hk_host_0000000000000000000000000000000a",
          )[0]!;
          assert.ok(nodeACheck);
          assert.equal(nodeACheck.checked, false);
          await act(async () => {
            (getReactProps(nodeACheck)?.onChange as (ev: { target: { checked: boolean } }) => void)({
              target: { checked: true },
            });
            await flushMicrotasks(8);
          });

          assert.equal(pill.getAttribute("data-multi-selected"), "true");
          assert.equal(pill.getAttribute("data-selected-count"), "2");
          assert.match(pill.textContent, /已选 2 台/);
          assert.ok(calls.some((c) => c.method === "shell.runtime.setSelection"));

          // Switch to overview mode (Form A)
          const overviewBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-view-overview")[0]!;
          assert.ok(overviewBtn);
          await act(async () => {
            (getReactProps(overviewBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.ok(calls.some((c) => c.method === "shell.runtime.setViewMode" && c.params.multiViewMode === "overview"));
          assert.equal(pill.getAttribute("data-multi-view-mode"), "overview");

          // Desktop openWindow button invokes shell.runtime.openWindow
          const openWinBtns = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-window");
          assert.ok(openWinBtns.length >= 2);
          await act(async () => {
            (getReactProps(openWinBtns[1]!)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.ok(calls.some((c) => c.method === "shell.runtime.openWindow" && c.params.target === "hk_host_0000000000000000000000000000000a"));

          // Re-open popover and test pairing code mutual lock + MOBILE_GATEWAY_DISABLED jump button
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const openPairBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-pair")[0]!;
          await act(async () => {
            (getReactProps(openPairBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const codeInput = document.body.findAll((el) => el.getAttribute("data-field") === "runtime-pair-code")[0]!;
          const mutualInput = document.body.findAll((el) => el.getAttribute("data-field") === "runtime-pair-mutual")[0]!;
          assert.equal(mutualInput.checked, false);

          // Paste one-way code -> mutual checkbox becomes disabled
          await act(async () => {
            (getReactProps(codeInput)?.onChange as (ev: { target: { value: string } }) => void)({
              target: { value: encodeCode({ v: 1, hid: "hk_host_0000000000000000000000000000000c" }) },
            });
            await flushMicrotasks(4);
          });
          assert.equal(mutualInput.disabled, true, "one-way code must disable mutual checkbox");
          assert.match(document.body.textContent, /仅授予单向访问/);

          // Paste mutual-enabled code -> checkbox re-enables; submit with mutual=true when local disabled -> shows jump button
          await act(async () => {
            (getReactProps(codeInput)?.onChange as (ev: { target: { value: string } }) => void)({
              target: { value: encodeCode({ v: 1, hid: "hk_host_0000000000000000000000000000000c", mutual: true }) },
            });
            await flushMicrotasks(4);
          });
          assert.equal(mutualInput.disabled, false);
          await act(async () => {
            (getReactProps(mutualInput)?.onChange as (ev: { target: { checked: boolean } }) => void)({
              target: { checked: true },
            });
            await flushMicrotasks(4);
          });
          const submitBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-pair-submit")[0]!;
          await act(async () => {
            (getReactProps(submitBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          const jumpBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-local-remote-settings")[0]!;
          assert.ok(jumpBtn, "MOBILE_GATEWAY_DISABLED must offer one-click jump to local remote settings");
          await act(async () => {
            (getReactProps(jumpBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          assert.equal(openedSettings, 1);

          // SingleNodeScopeBar renders when 2+ nodes selected and forwards its menu open state
          assert.ok(latestState);
          const scopeChanges: boolean[] = [];
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(SingleNodeScopeBar, {
                    runtimeState: latestState,
                    onOpenChange: (open: boolean) => scopeChanges.push(open),
                  }),
                ),
              }),
            );
            await flushMicrotasks(6);
          });
          const scopeBar = container.findAll((el) => el.hasAttribute("data-single-node-scope-bar"))[0]!;
          assert.ok(scopeBar);
          assert.match(scopeBar.textContent, /当前配置节点/);
          assert.match(scopeBar.textContent, /严格单机隔离/);
          const scopeTrigger = scopeBar.findAll((el) => el.getAttribute("data-action-menu-trigger") === "true")[0]!;
          assert.ok(scopeTrigger, "scope bar switch must render an ActionMenu trigger");
          await act(async () => {
            (getReactProps(scopeTrigger)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(6);
          });
          assert.equal(document.body.findAll((el) => el.getAttribute("role") === "menu").length, 1);
          assert.deepEqual(scopeChanges, [false, true]);
          await act(async () => {
            (getReactProps(scopeTrigger)?.onClick as (() => void) | undefined)?.();
            await flushMicrotasks(6);
          });
          assert.equal(document.body.findAll((el) => el.getAttribute("role") === "menu").length, 0);
          assert.deepEqual(scopeChanges, [false, true, false]);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("Wave 3 rework: covers W3-B01/B02 pairing reset & in-flight guard, W3-B04 revoked disable, W3-B05 McpSecretsSection reset, UX-02 web container gate, UX-03 openWindow check, and W3-N01 local switch", async () => {
    const { RemoteSettingsTab, RuntimeSwitcherControl, McpSecretsSection } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    const encodeCode = (obj: Record<string, unknown>) =>
      `HIKOO1-${Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")}`;
    try {
      // 1. W3-B01 + W3-B02 in RemoteSettingsTab: cancel/reopen/change code resets mutual; in-flight disables cancel
      await withFakeDom(async ({ document, container }) => {
        const pairCalls: Array<{ code: string; mutual?: unknown }> = [];
        let resolveDelayedPair: ((v: unknown) => void) | null = null;
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local", nativeFileDialog: true },
          onRuntimePair: (code, params) => {
            pairCalls.push({ code, mutual: params.mutual });
            if (pairCalls.length === 2) {
              return new Promise((resolve) => {
                resolveDelayedPair = resolve;
              });
            }
            return { mutualResult: { requested: Boolean(params.mutual), completed: false } };
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });

          const openBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-open-pair")[0]!;
          await act(async () => {
            (getReactProps(openBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const codeA = encodeCode({ v: 1, hid: "hk_host_0000000000000000000000000000000a", mutual: true });
          const codeB = encodeCode({ v: 1, hid: "hk_host_0000000000000000000000000000000b", mutual: true });
          let input = container.findAll((el) => el.getAttribute("data-field") === "remote-bind-code")[0]!;
          let mutual = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-mutual")[0]!;
          await act(async () => {
            (getReactProps(input)?.onChange as (ev: { target: { value: string } }) => void)({ target: { value: codeA } });
            await flushMicrotasks(2);
          });
          await act(async () => {
            (getReactProps(mutual)?.onChange as (ev: { target: { checked: boolean } }) => void)({ target: { checked: true } });
            await flushMicrotasks(2);
          });
          assert.equal(mutual.checked, true);

          // Cancel, reopen, paste Code B without re-checking mutual -> must submit WITHOUT mutual:true
          const cancelBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-cancel")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const openBtn2 = container.findAll((el) => el.getAttribute("data-action") === "remote-open-pair")[0]!;
          await act(async () => {
            (getReactProps(openBtn2)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          input = container.findAll((el) => el.getAttribute("data-field") === "remote-bind-code")[0]!;
          mutual = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-mutual")[0]!;
          assert.equal(mutual.checked, false, "W3-B01: reopening bind box must reset mutual checkbox");
          await act(async () => {
            (getReactProps(input)?.onChange as (ev: { target: { value: string } }) => void)({ target: { value: codeB } });
            await flushMicrotasks(2);
          });
          assert.equal(mutual.checked, false);
          const submitBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-submit")[0]!;
          await act(async () => {
            (getReactProps(submitBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(pairCalls.length, 1);
          assert.equal(pairCalls[0]!.mutual, undefined, "W3-B01: must not inherit previous mutual=true after cancel+reopen");

          // W3-B02: Start delayed pairing -> cancel button must be disabled while in flight
          const openBtn3 = container.findAll((el) => el.getAttribute("data-action") === "remote-open-pair")[0]!;
          await act(async () => {
            (getReactProps(openBtn3)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          input = container.findAll((el) => el.getAttribute("data-field") === "remote-bind-code")[0]!;
          await act(async () => {
            (getReactProps(input)?.onChange as (ev: { target: { value: string } }) => void)({ target: { value: codeA } });
            await flushMicrotasks(2);
          });
          const submitBtn2 = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-submit")[0]!;
          await act(async () => {
            (getReactProps(submitBtn2)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const cancelBusyBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-bind-cancel")[0]!;
          assert.equal(cancelBusyBtn.disabled, true, "W3-B02: cancel must be disabled while pairing is in flight");
          await act(async () => {
            resolveDelayedPair?.({ mutualResult: { requested: false, completed: false } });
            await flushMicrotasks(8);
          });
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 2. UX-02 / BEAR-8 + W3-B04 (frontend revoked disable): outer container==="web" MUST hide openWindow even if runtimeState.capabilities says electron
      await withFakeDom(async ({ document, container }) => {
        const revokedHostId = "hk_host_0000000000000000000000000000000a";
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote", nativeFileDialog: false },
          runtimeState: {
            activeTarget: { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
            capabilities: {
              container: "electron",
              runtimeLocation: "local",
              nativeFileDialog: true,
              nativeDirectoryTarget: true,
              nativeWindowControls: true,
              nativePreviewView: true,
              powerSaveBlocker: true,
            },
            boundNodes: [{ hostId: revokedHostId, hostAlias: "Revoked Mac", hostSigningPublicKey: "ed25519-pub-a", deviceId: "hk_dev_00000000000000000000000000000001", endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-05-01T00:00:00Z" }],
            selectedNodeIds: ["local", revokedHostId],
            selectedTargets: [
              { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
              { kind: "remote", hostId: revokedHostId, hostAlias: "Revoked Mac", platform: "darwin", status: "revoked" },
            ],
            multiViewMode: "merged",
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, { onOpenRemoteSettings: () => {} }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });
          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const openWindowBtns = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-window");
          assert.equal(openWindowBtns.length, 0, "UX-02: ?container=web must hide open-window buttons in runtime popover");
          const revokedRow = document.body.findAll((el) => el.getAttribute("data-runtime-row") === revokedHostId)[0]!;
          const soloBtn = revokedRow.findAll((el) => el.getAttribute("data-action") === "runtime-solo-switch")[0]!;
          assert.equal(soloBtn.disabled, true, "W3-B04: revoked node row must disable Solo button");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 3. UX-03 + W3-N01: openWindow returning false shows error toast (no success toast); MOBILE_GATEWAY_DISABLED switches to local before opening settings
      await withFakeDom(async ({ document, container }) => {
        const switchTargets: string[] = [];
        let openedSettings = 0;
        const hostA = "hk_host_0000000000000000000000000000000a";
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "remote", nativeFileDialog: false },
          runtimeState: {
            activeTarget: { kind: "remote", hostId: hostA, hostAlias: "Node A", platform: "darwin", status: "connected", tier: "lan" },
            capabilities: {
              container: "electron",
              runtimeLocation: "remote",
              nativeFileDialog: false,
              nativeDirectoryTarget: false,
              nativeWindowControls: true,
              nativePreviewView: false,
              powerSaveBlocker: false,
            },
            boundNodes: [{ hostId: hostA, hostAlias: "Node A", hostSigningPublicKey: "ed25519-pub-a", deviceId: "hk_dev_00000000000000000000000000000001", endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-05-01T00:00:00Z" }],
            selectedNodeIds: [hostA, "local"],
            selectedTargets: [
              { kind: "remote", hostId: hostA, hostAlias: "Node A", platform: "darwin", status: "connected", tier: "lan" },
              { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
            ],
            multiViewMode: "merged",
          },
          onRuntimeOpenWindow: () => false,
          onRuntimeSwitch: (target) => {
            switchTargets.push(target);
            return {
              activeTarget: { kind: "local", hostId: target, hostAlias: "Local", platform: "darwin", status: "connected" },
              boundNodes: [{ hostId: hostA, hostAlias: "Node A", hostSigningPublicKey: "ed25519-pub-a", deviceId: "hk_dev_00000000000000000000000000000001", endpoints: { lan: [], privateNet: [] }, pairedAt: "2026-05-01T00:00:00Z" }],
              selectedNodeIds: [hostA, "local"],
              selectedTargets: [
                { kind: "remote", hostId: hostA, hostAlias: "Node A", platform: "darwin", status: "connected", tier: "lan" },
                { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
              ],
              multiViewMode: "merged",
            };
          },
          onRuntimePair: () => {
            const err = new Error("Local remote access is disabled") as Error & { code?: string; details?: { code?: string } };
            err.code = "FAILED_PRECONDITION";
            err.details = { code: "MOBILE_GATEWAY_DISABLED" };
            throw err;
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RuntimeSwitcherControl, { onOpenRemoteSettings: () => { openedSettings += 1; } }),
                ),
              }),
            );
            await flushMicrotasks(10);
          });
          const pill = container.findAll((el) => el.hasAttribute("data-runtime-switcher"))[0]!;
          await act(async () => {
            (getReactProps(pill)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const openWinBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-window")[0]!;
          await act(async () => {
            (getReactProps(openWinBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.match(document.body.textContent, /无法打开/, "UX-03: openWindow returning false must surface error");

          // Trigger MOBILE_GATEWAY_DISABLED while on remote Node A -> jump button must switch to local FIRST
          const openPairBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-pair")[0]!;
          await act(async () => {
            (getReactProps(openPairBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const codeInput = document.body.findAll((el) => el.getAttribute("data-field") === "runtime-pair-code")[0]!;
          const mutualInput = document.body.findAll((el) => el.getAttribute("data-field") === "runtime-pair-mutual")[0]!;
          await act(async () => {
            (getReactProps(codeInput)?.onChange as (ev: { target: { value: string } }) => void)({
              target: { value: encodeCode({ v: 1, hid: "hk_host_0000000000000000000000000000000c", mutual: true }) },
            });
            await flushMicrotasks(2);
          });
          await act(async () => {
            (getReactProps(mutualInput)?.onChange as (ev: { target: { checked: boolean } }) => void)({ target: { checked: true } });
            await flushMicrotasks(2);
          });
          const submitBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-pair-submit")[0]!;
          await act(async () => {
            (getReactProps(submitBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          const jumpBtn = document.body.findAll((el) => el.getAttribute("data-action") === "runtime-open-local-remote-settings")[0]!;
          await act(async () => {
            (getReactProps(jumpBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.deepEqual(switchTargets, ["local"], "W3-N01: must switch to local before opening local remote settings");
          assert.equal(openedSettings, 1);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 4. W3-B05: McpSecretsSection clears Node A draft when switching to Node B even with identical secretRef
      await withFakeDom(async ({ container }) => {
        const savedCalls: Array<{ node: string; value: string }> = [];
        const groups = [
          {
            mcpId: "github",
            mcpName: "GitHub MCP",
            transport: "stdio",
            referencedBy: [],
            secretRefs: [{ key: "GITHUB_TOKEN", scope: "env" as const, secretRef: "mcp.github.GITHUB_TOKEN" }],
          },
        ];
        const saveA = async (_m: string, _k: string, value: string) => {
          savedCalls.push({ node: "A", value });
        };
        const saveB = async (_m: string, _k: string, value: string) => {
          savedCalls.push({ node: "B", value });
        };
        const noopDel = async () => {};
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                PaperToastProvider,
                null,
                createElement(McpSecretsSection, {
                  scopeKey: "node-a",
                  groups,
                  configuredByRef: {},
                  loading: false,
                  onSaveSecret: saveA,
                  onDeleteSecret: noopDel,
                }),
              ),
            );
            await flushMicrotasks(4);
          });
          const editBtn = container.findAll((el) => el.getAttribute("data-action") === "edit-mcp-secret")[0]!;
          await act(async () => {
            (getReactProps(editBtn)?.onClick as () => void)();
            await flushMicrotasks(4);
          });
          const secretInput = container.findAll((el) => el.tagName === "INPUT")[0]!;
          await act(async () => {
            (getReactProps(secretInput)?.onChange as (ev: { target: { value: string } }) => void)({
              target: { value: "node-a-placeholder-secret" },
            });
            await flushMicrotasks(2);
          });

          // Switch in-place to Node B with identical secretRef -> editor must close and draft cleared!
          await act(async () => {
            root.render(
              createElement(
                PaperToastProvider,
                null,
                createElement(McpSecretsSection, {
                  scopeKey: "node-b",
                  groups,
                  configuredByRef: {},
                  loading: false,
                  onSaveSecret: saveB,
                  onDeleteSecret: noopDel,
                }),
              ),
            );
            await flushMicrotasks(4);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "save-mcp-secret").length,
            0,
            "W3-B05: switching config node must close editor and discard previous node draft",
          );
          assert.equal(savedCalls.length, 0);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("UX Addendum #2: local pairing card enables allowEnvBorrow locally before pairing.create, warns when OS sandbox unsupported, and aborts pairing on update failure", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const callOrder: string[] = [];
        const { bridge, calls } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: {
            enabled: true,
            allowEnvBorrow: false,
            osSandboxSupported: false,
            osSandboxReason: "Windows has no OS file-write sandbox",
            resolvedStorageRoot: "D:\\hikoo-remote",
          },
          onConfigUpdate: (patch) => {
            callOrder.push(`config.update:${JSON.stringify(patch)}`);
            return {
              enabled: true,
              allowSecretReveal: false,
              allowEnvBorrow: Boolean(patch.allowEnvBorrow),
              osSandboxSupported: false,
              osSandboxReason: "Windows has no OS file-write sandbox",
              resolvedStorageRoot: "D:\\hikoo-remote",
              hostId: "hk_host_0000000000000000000000000000000a",
              hostSigningPublicKey: "ed25519-pub-a",
              hostAlias: "Win11 Host",
              listenHost: "0.0.0.0",
              port: 19730,
              privateNet: [],
              relayState: "unconfigured",
              mdnsActive: false,
              endpoints: { lan: ["ws://192.168.1.20:19730/hikoo/v1"], privateNet: [] },
            };
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    PaperToastProvider,
                    null,
                    createElement(RemoteSettingsTab, { active: true }),
                  ),
                },
              ),
            );
            await flushMicrotasks(8);
          });

          // Checkbox defaults to unchecked and honest Windows sandbox warning appears once checked
          const borrowOpt = container.findAll(
            (el) => el.getAttribute("data-action") === "remote-pairing-allow-env-borrow",
          )[0]!;
          assert.ok(borrowOpt, "pairing card must show local allowEnvBorrow checkbox");
          assert.equal(getReactProps(borrowOpt)?.checked, false);
          assert.equal(
            container.findAll((el) => el.getAttribute("data-pairing-sandbox-warning") === "true").length,
            0,
          );

          await act(async () => {
            (getReactProps(borrowOpt)?.onChange as (ev: { target: { checked: boolean } }) => void)({
              target: { checked: true },
            });
            await flushMicrotasks(4);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-pairing-sandbox-warning") === "true").length,
            1,
            "Windows / !osSandboxSupported must display honest no-sandbox warning under pairing option",
          );

          const createBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-create")[0]!;
          await act(async () => {
            (getReactProps(createBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });

          const throneCalls = calls
            .filter((c) => c.method === "throne.call")
            .map((c) => ({ method: String(c.params.method), params: c.params.params as Record<string, unknown> }));
          const updateIdx = throneCalls.findIndex(
            (c) => c.method === "remote.config.update" && c.params?.allowEnvBorrow === true,
          );
          const pairIdx = throneCalls.findIndex((c) => c.method === "remote.pairing.create");
          assert.ok(updateIdx >= 0, "must call local-only remote.config.update({ allowEnvBorrow: true })");
          assert.ok(pairIdx > updateIdx, "remote.config.update must complete before remote.pairing.create");
          assert.deepEqual(
            throneCalls[pairIdx].params,
            {},
            "remote.pairing.create must NOT alter MobilePairingPayloadV1 parameters",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // Counterexample: update failure aborts pairing creation, and remote viewing hides checkbox + locks switches
      await withFakeDom(async ({ container }) => {
        const { bridge, calls } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: false, osSandboxSupported: true },
          onConfigUpdate: async () => {
            throw new Error("FORBIDDEN_TEST");
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    PaperToastProvider,
                    null,
                    createElement(RemoteSettingsTab, { active: true }),
                  ),
                },
              ),
            );
            await flushMicrotasks(8);
          });
          const borrowOpt = container.findAll(
            (el) => el.getAttribute("data-action") === "remote-pairing-allow-env-borrow",
          )[0]!;
          await act(async () => {
            (getReactProps(borrowOpt)?.onChange as (ev: { target: { checked: boolean } }) => void)({
              target: { checked: true },
            });
            await flushMicrotasks(2);
          });
          const createBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-create")[0]!;
          await act(async () => {
            (getReactProps(createBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          const pairCalls = calls.filter(
            (c) => c.method === "throne.call" && c.params.method === "remote.pairing.create",
          );
          assert.equal(pairCalls.length, 0, "failed allowEnvBorrow update must abort pairing code creation");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "remote" },
          status: { enabled: true, allowEnvBorrow: false, osSandboxSupported: false },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    PaperToastProvider,
                    null,
                    createElement(RemoteSettingsTab, { active: true }),
                  ),
                },
              ),
            );
            await flushMicrotasks(8);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "remote-pairing-allow-env-borrow").length,
            0,
            "remote viewing must hide pairing allowEnvBorrow checkbox",
          );
          const borrowToggle = container.findAll((el) => el.getAttribute("data-action") === "remote-allow-env-borrow")[0]!;
          assert.equal(getReactProps(borrowToggle)?.disabled, true, "remote viewing must lock allowEnvBorrow toggle");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-remote-local-only") === "envBorrow").length,
            1,
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-remote-local-only") === "storageRoot").length,
            1,
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders active env borrow tasks with interrupt, on-demand mounted targets with redline note & lease release, and protocol mismatch badge", async () => {
    const { RemoteSettingsTab, RuntimeSwitcherControl } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const interrupted: string[] = [];
        const released: string[] = [];
        const incompatHost = "hk_host_0000000000000000000000000000000b";
        const { bridge, calls, emit } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: {
            enabled: true,
            allowEnvBorrow: true,
            osSandboxSupported: true,
            resolvedStorageRoot: "/Users/test/.hikoo/remote-workspaces",
            deviceNotes: { "adb:PIXEL9": "仅测 debug 包" },
          },
          envTasks: [
            {
              runId: "run-42",
              hubHostId: "hk_host_11111111111111111111111111111111",
              hubAlias: "Mac Studio",
              workspaceId: "ws-mobile",
              workspaceName: "Mobile App",
              memberId: "backend",
              memberName: "纯后端",
              command: "pnpm test",
              startedAt: "2026-12-29T16:00:00.000Z",
              deviceIds: ["adb:PIXEL9"],
            },
          ],
          targetsResult: {
            probedAt: "2026-12-29T16:01:00.000Z",
            sandbox: { supported: true, backend: "seatbelt" },
            targets: [
              {
                id: "adb:PIXEL9",
                kind: "android-device",
                name: "Pixel 9 Pro",
                state: "online",
                exclusive: true,
                details: { serial: "PIXEL9", api: "35" },
                redlineNote: "仅测 debug 包",
                lease: {
                  holderKey: "task:hub:ws-mobile:backend:run-42",
                  hubHostId: "hk_host_11111111111111111111111111111111",
                  workspaceId: "ws-mobile",
                  memberId: "backend",
                  mode: "task",
                  summary: "pnpm test",
                  acquiredAt: "2026-12-29T16:00:00.000Z",
                  expiresAt: "2026-12-29T16:05:00.000Z",
                },
              },
            ],
          },
          runtimeState: {
            activeTarget: { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
            capabilities: {
              container: "electron",
              runtimeLocation: "local",
              nativeWindowControls: true,
              nativeFileDialog: true,
              nativeDirectoryTarget: true,
              nativePreviewView: true,
              powerSaveBlocker: true,
            },
            selectedNodeIds: ["local", incompatHost],
            selectedTargets: [
              { kind: "local", hostId: "local", hostAlias: "Local", platform: "darwin", status: "connected" },
              {
                kind: "remote",
                hostId: incompatHost,
                hostAlias: "Old Win Node",
                platform: "win32",
                status: "offline",
                errorCode: "PROTOCOL_INCOMPATIBLE",
              },
            ],
            multiViewMode: "merged",
            boundNodes: [
              {
                hostId: incompatHost,
                hostAlias: "Old Win Node",
                hostSigningPublicKey: "ed25519-pub-b",
                deviceId: "hk_dev_00000000000000000000000000000001",
                endpoints: { lan: [], privateNet: [] },
                pairedAt: "2026-12-25T09:10:00.000Z",
              },
            ],
          },
          onEnvInterrupt: (runId) => {
            interrupted.push(runId);
            return { interrupted: true };
          },
          onForceReleaseLease: (deviceId) => {
            released.push(deviceId);
            return { released: true };
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(
                  PaperToastProvider,
                  null,
                  createElement(RemoteSettingsTab, { active: true }),
                  createElement(RuntimeSwitcherControl, { onOpenRemoteSettings: () => undefined }),
                ),
              }),
            );
            await flushMicrotasks(8);
          });

          const text = container.textContent;
          assert.match(text, /当前正在借用本机环境（1 个任务）/);
          assert.match(text, /Pixel 9 Pro/);
          assert.match(text, /Android 真机/);
          assert.match(text, /版本不兼容 · 请升级旧端/);
          assert.match(text, /通信协议版本不兼容/);

          // Interrupt active borrow task
          const interruptBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-env-interrupt")[0]!;
          await act(async () => {
            (getReactProps(interruptBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(interrupted, ["run-42"]);

          // Live event clears banner
          await act(async () => {
            emit(REMOTE_ENV_TASKS_CHANGED_EVENT, []);
            await flushMicrotasks(4);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-remote-env-active-banner") !== null).length, 0);

          // Force release device lease sends expectedHolderKey + expectedAcquiredAt (BULL-12)
          const releaseBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-lease-force-release")[0]!;
          await act(async () => {
            (getReactProps(releaseBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(released, ["adb:PIXEL9"]);
          const releaseCall = calls.find(
            (c) => c.method === "throne.call" && c.params.method === "remote.leases.forceRelease",
          );
          assert.equal((releaseCall?.params.params as Record<string, unknown>)?.expectedHolderKey, "task:hub:ws-mobile:backend:run-42");
          assert.equal((releaseCall?.params.params as Record<string, unknown>)?.expectedAcquiredAt, "2026-12-29T16:00:00.000Z");

          // On-demand targets refresh passes force: true
          const refreshBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-targets-refresh")[0]!;
          await act(async () => {
            (getReactProps(refreshBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.ok(
            calls.some(
              (c) =>
                c.method === "throne.call" &&
                c.params.method === "remote.targets.list" &&
                (c.params.params as { force?: boolean })?.force === true,
            ),
            "manual refresh must call remote.targets.list({ force: true })",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("Stage 5 rework: BEAR-05 remote gating & friendly details, BULL-12 target refresh event & stale lease guard, UX-P1-1 plain English sandbox copy, and secondary simulator collapse", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    try {
      // 1. Remote view (English): must NOT call remote.env.listActive, must hide forceRelease & interrupt,
      // must NOT leak Chinese or Seatbelt/stripped env vars/process-tree kill, must suppress duplicate serial,
      // and must tuck idle simulators into secondary <details>.
      i18n.set("en");
      await withFakeDom(async ({ container }) => {
        const { bridge, calls, emit } = makeRemoteBridge({
          locale: "en",
          capabilities: { container: "web", runtimeLocation: "remote" },
          status: {
            enabled: true,
            allowEnvBorrow: true,
            osSandboxSupported: false,
            osSandboxReason: "当前进程已在 Seatbelt 内，无法叠加工作区沙箱。",
            resolvedStorageRoot: "/tmp/cache/root",
            deviceNotes: { "adb:pixel9": "Debug builds only" },
          },
          targetsResult: {
            probedAt: "2026-12-29T17:00:00.000Z",
            sandbox: { supported: false, reason: "当前进程已在 Seatbelt 内" },
            targets: [
              {
                id: "adb:galaxy-s24",
                kind: "android-device",
                name: "galaxy-s24",
                state: "unauthorized",
                exclusive: true,
                details: { serial: "galaxy-s24" },
                lease: {
                  holderKey: "task:hub:ws:backend:run-1",
                  hubHostId: "hk_host_11111111111111111111111111111111",
                  workspaceId: "ws-secret-id",
                  memberId: "backend",
                  mode: "task",
                  summary: "adb test",
                  acquiredAt: "2026-12-29T17:00:00.000Z",
                  expiresAt: "2026-12-29T17:05:00.000Z",
                },
              },
              {
                id: "sim:iphone-16",
                kind: "ios-simulator",
                name: "iPhone 16 Standby",
                state: "available",
                exclusive: false,
              },
            ],
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    PaperToastProvider,
                    null,
                    createElement(RemoteSettingsTab, { active: true }),
                  ),
                },
              ),
            );
            await flushMicrotasks(8);
          });

          assert.equal(
            calls.some((c) => c.method === "throne.call" && c.params.method === "remote.env.listActive"),
            false,
            "BEAR-05: remote view must NOT invoke local-only remote.env.listActive",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "remote-lease-force-release").length,
            0,
            "BEAR-05: remote view must hide Force Release button",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-remote-local-only") === "forceRelease").length,
            1,
            "BEAR-05: remote view must show Host only lock badge beside active lease",
          );
          const text = container.textContent;
          assert.doesNotMatch(text, /[\u4e00-\u9fff]/, "UX-P1-1: English Remote Access must have 0 CJK leakage");
          assert.doesNotMatch(text, /Seatbelt|stripped env vars|process-tree kill/i, "UX-P1-1: no internal jargon in sandbox notice");
          assert.doesNotMatch(text, /Serial:\s*galaxy-s24/i, "UX-P3-5: duplicate serial matching target name must be omitted");
          assert.doesNotMatch(text, /ws-secret-id/, "BEAR-05: lease bar must not leak raw workspaceId");
          assert.match(text, /Read-only remotely/, "UX-P2-3: remote mounted targets copy must honestly explain read-only");
          assert.equal(
            container.findAll((el) => el.getAttribute("data-remote-targets-secondary") !== null).length,
            1,
            "BEAR-05: standby simulators without notes/leases must collapse into secondary <details>",
          );

          // BULL-12: REMOTE_TARGETS_CHANGED_EVENT triggers fresh remote.targets.list
          const targetsBefore = calls.filter(
            (c) => c.method === "throne.call" && c.params.method === "remote.targets.list",
          ).length;
          await act(async () => {
            emit(REMOTE_TARGETS_CHANGED_EVENT, {});
            await flushMicrotasks(6);
          });
          const targetsAfter = calls.filter(
            (c) => c.method === "throne.call" && c.params.method === "remote.targets.list",
          ).length;
          assert.ok(targetsAfter > targetsBefore, "BULL-12: core.remoteTargets.changed must refresh targets list");
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // 2. Local view: BEAR-05④ no-sandbox notice stays hidden while allowEnvBorrow is OFF (no duplicate warning stack),
      // and task.deviceIds displays friendly target name instead of raw adb:PIXEL9
      i18n.set("zh-CN");
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: false, osSandboxSupported: false },
          targetsResult: {
            probedAt: "2026-12-29T17:00:00.000Z",
            sandbox: { supported: false },
            targets: [
              { id: "adb:PIXEL9", kind: "android-device", name: "Pixel 9 Pro", state: "online", exclusive: true },
            ],
          },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(
                UiBridgeProvider,
                {
                  bridge,
                  scrollbars: "native",
                  children: createElement(
                    PaperToastProvider,
                    null,
                    createElement(RemoteSettingsTab, { active: true }),
                  ),
                },
              ),
            );
            await flushMicrotasks(8);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-env-sandbox-notice") === "true").length,
            0,
            "BEAR-05④: no-sandbox warning in section 3.5 stays hidden while allowEnvBorrow is off",
          );
          assert.equal(
            container.findAll((el) => el.getAttribute("data-action") === "remote-device-note-expand").length,
            1,
            "BEAR-05③: un-noted target collapses redline input behind Add Redline Note button",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("track2: renders async long jobs (cancel/discard) and local-only authorizedAssetMounts add/remove", async () => {
    const { RemoteSettingsTab } = await loadRemoteModule();
    const prevLocale = i18n.get();
    i18n.set("zh-CN");
    try {
      await withFakeDom(async ({ container }) => {
        const asyncJobs = [
          {
            jobId: "job-running-1",
            hubHostId: "hk_host_0000000000000000000000000000000a",
            hubAlias: "Win Hub",
            workspaceId: "ws-film",
            workspaceName: "Film Studio",
            memberId: "render-worker",
            memberName: "Render Worker",
            callerScope: "ws-film:render-worker",
            command: "blender -b scene.blend -a",
            execState: "running",
            deliveryState: "waiting_exec",
            startedAt: "2026-12-31T09:00:00.000Z",
            deadlineAt: "2026-12-31T13:00:00.000Z",
          },
          {
            jobId: "job-pending-2",
            hubHostId: "hk_host_0000000000000000000000000000000a",
            hubAlias: "Win Hub",
            workspaceId: "ws-film",
            workspaceName: "Film Studio",
            memberId: "render-worker",
            memberName: "Render Worker",
            callerScope: "ws-film:render-worker",
            command: "ffmpeg -i out.mp4",
            execState: "succeeded",
            deliveryState: "pending_collect",
            startedAt: "2026-12-31T08:00:00.000Z",
            finishedAt: "2026-12-31T08:20:00.000Z",
            deadlineAt: "2026-12-31T12:00:00.000Z",
            retainUntil: "2027-01-03T08:20:00.000Z",
          },
        ];
        const jobActions: Array<{ method: string; jobId: string }> = [];
        const mountPatches: Array<Record<string, unknown>> = [];
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: true },
          onConfigUpdate: (patch) => {
            if (patch.authorizedAssetMounts) mountPatches.push(patch.authorizedAssetMounts as Record<string, unknown>);
            return {
              enabled: true,
              hostAlias: "Studio Mac",
              listenHost: "0.0.0.0",
              privateNet: [],
              allowSecretReveal: false,
              allowEnvBorrow: true,
              hostId: "hk_host_00000000000000000000000000000001",
              hostSigningPublicKey: "ed25519-pub",
              endpoints: { lan: [], privateNet: [] },
              relayState: "unconfigured",
              mdnsActive: false,
              osSandboxSupported: true,
              authorizedAssetMounts:
                (patch.authorizedAssetMounts as Record<string, unknown>)?.["render-assets"] === null
                  ? {}
                  : { "render-assets": { hostPath: "/Volumes/RenderAssets", mode: "ro" } },
            } as unknown as RemoteGatewayStatus;
          },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call") {
            const inner = String(params.method ?? "");
            const innerParams = (params.params ?? {}) as Record<string, unknown>;
            if (inner === "remote.env.job.list") return asyncJobs as T;
            if (inner === "remote.env.job.cancel" || inner === "remote.env.job.discard") {
              jobActions.push({ method: inner, jobId: String(innerParams.jobId ?? "") });
              return { ok: true } as T;
            }
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(8);
          });
          assert.match(container.textContent, /后台异步长作业（在途 \/ 待收：2）/);
          assert.match(container.textContent, /待主控回收产物/);

          const cancelBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-cancel")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          const discardBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-discard")[0]!;
          await act(async () => {
            (getReactProps(discardBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(jobActions, [
            { method: "remote.env.job.cancel", jobId: "job-running-1" },
            { method: "remote.env.job.discard", jobId: "job-pending-2" },
          ]);

          // Add & remove local authorizedAssetMounts
          const keyInput = container.findAll((el) => el.getAttribute("data-field") === "remote-asset-mount-key")[0]!;
          const pathInput = container.findAll((el) => el.getAttribute("data-field") === "remote-asset-mount-path")[0]!;
          const addBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-asset-mount-add")[0]!;
          await act(async () => {
            (getReactProps(keyInput)?.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "render-assets" } });
            (getReactProps(pathInput)?.onChange as (ev: { target: { value: string } }) => void)({ target: { value: "/Volumes/RenderAssets" } });
          });
          await act(async () => {
            (getReactProps(addBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(mountPatches[0], { "render-assets": { hostPath: "/Volumes/RenderAssets", mode: "ro" } });
          const removeBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-asset-mount-remove")[0]!;
          assert.ok(removeBtn);
          await act(async () => {
            (getReactProps(removeBtn)?.onClick as () => void)();
            await flushMicrotasks(6);
          });
          assert.deepEqual(mountPatches[1], { "render-assets": null });
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // Remote view locks authorizedAssetMounts as local-only (0 add/remove buttons)
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(8);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-remote-local-only") === "authorizedAssetMounts").length, 1);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-asset-mount-add").length, 0);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // BULL-02: Hub-only ledger job (collect_failed) displays when node list is empty, with copyable jobId and ZERO node cancel/discard buttons
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        const invokedMethods: Array<{ pluginId: unknown; method: unknown }> = [];
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call") {
            invokedMethods.push({ pluginId: params.pluginId, method: params.method });
            if (params.method === "remote.env.job.list") return [] as T;
            if (params.pluginId === "hikoo.as-ai-has-written" && params.method === "remote.jobs.list") {
              return [
                {
                  jobId: "job-hub-collect-err-1",
                  hubHostId: "local",
                  nodeId: "hk_host_gpu_b",
                  nodeAlias: "Win GPU B",
                  workspaceId: "ws-film",
                  workspaceName: "Film Studio",
                  memberId: "render-worker",
                  memberName: "Render Worker",
                  callerScope: "ws-film:render-worker",
                  command: "blender -b shot.blend -a",
                  execState: "succeeded",
                  deliveryState: "collect_failed",
                  startedAt: "2026-12-31T08:30:00.000Z",
                  deadlineAt: "2026-12-31T12:30:00.000Z",
                },
              ] as T;
            }
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(
            invokedMethods.some((m) => m.pluginId === "hikoo.as-ai-has-written" && m.method === "remote.jobs.list"),
            true,
            "local hub must query as-ai-has-written remote.jobs.list",
          );
          assert.equal(container.findAll((el) => el.getAttribute("data-async-job-id") === "job-hub-collect-err-1").length, 1);
          assert.equal(container.findAll((el) => el.getAttribute("data-async-job-source") === "hub").length, 1);
          assert.match(container.textContent, /job-hub-collect-err-1/);
          assert.match(container.textContent, /回收失败待重试/);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-copy-id").length, 1);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-cancel").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-discard").length, 0);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // BULL-03: Out-of-order job refreshes do not resurrect stale jobs; cancel racing with completion updates state & toast accurately even if follow-up refresh fails; legacy remote node displays upgrade hint
      await withFakeDom(async ({ container }) => {
        const runningJob = {
          jobId: "job-race-1",
          hubHostId: "hk_host_0000000000000000000000000000000a",
          hubAlias: "Win Hub",
          workspaceId: "ws-film",
          workspaceName: "Film Studio",
          memberId: "render-worker",
          memberName: "Render Worker",
          callerScope: "ws-film:render-worker",
          command: "blender -b race.blend -a",
          execState: "running" as const,
          deliveryState: "waiting_exec" as const,
          startedAt: "2026-12-31T09:00:00.000Z",
          deadlineAt: "2026-12-31T13:00:00.000Z",
        };
        let listCallNum = 0;
        let releaseSlowFirstEventList: (() => void) | null = null;
        let failFollowupList = false;
        const { bridge, emit } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call") {
            if (params.method === "remote.jobs.list") return [] as T;
            if (params.method === "remote.env.job.list") {
              listCallNum += 1;
              if (failFollowupList) throw new Error("refresh timeout");
              if (listCallNum === 1) return [runningJob] as T;
              if (listCallNum === 2) {
                return new Promise<T>((resolve) => {
                  releaseSlowFirstEventList = () => resolve([runningJob] as T);
                });
              }
              return [] as T;
            }
            if (params.method === "remote.env.job.cancel") {
              failFollowupList = true;
              return {
                ...runningJob,
                execState: "succeeded",
                deliveryState: "pending_collect",
                finishedAt: "2026-12-31T09:10:00.000Z",
              } as T;
            }
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-async-job-id") === "job-race-1").length, 1);

          // Two rapid REMOTE_ENV_TASKS_CHANGED events: #2 hangs returning [runningJob], #3 resolves immediately with []
          await act(async () => {
            emit(REMOTE_ENV_TASKS_CHANGED_EVENT, []);
            await flushMicrotasks(2);
            emit(REMOTE_ENV_TASKS_CHANGED_EVENT, []);
            await flushMicrotasks(8);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-async-job-id") === "job-race-1").length, 0);
          await act(async () => {
            releaseSlowFirstEventList?.();
            await flushMicrotasks(8);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-async-job-id") === "job-race-1").length,
            0,
            "stale out-of-order job list must not resurrect completed job",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // BULL-03(b): cancel racing with completion updates card from returned summary even when refresh fails, and does not misreport cancelled
      await withFakeDom(async ({ container }) => {
        const runningJob = {
          jobId: "job-race-2",
          hubHostId: "hk_host_0000000000000000000000000000000a",
          hubAlias: "Win Hub",
          workspaceId: "ws-film",
          workspaceName: "Film Studio",
          memberId: "render-worker",
          memberName: "Render Worker",
          callerScope: "ws-film:render-worker",
          command: "blender -b race2.blend -a",
          execState: "running" as const,
          deliveryState: "waiting_exec" as const,
          startedAt: "2026-12-31T09:00:00.000Z",
          deadlineAt: "2026-12-31T13:00:00.000Z",
        };
        let listCalls = 0;
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call") {
            if (params.method === "remote.jobs.list") return [] as T;
            if (params.method === "remote.env.job.list") {
              listCalls += 1;
              if (listCalls === 1) return [runningJob] as T;
              throw new Error("timeout after cancel");
            }
            if (params.method === "remote.env.job.cancel") {
              return {
                ...runningJob,
                execState: "succeeded",
                deliveryState: "pending_collect",
              } as T;
            }
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          const cancelBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-cancel")[0]!;
          await act(async () => {
            (getReactProps(cancelBtn)?.onClick as () => void)();
            await flushMicrotasks(10);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-cancel").length, 0);
          assert.equal(container.findAll((el) => el.getAttribute("data-action") === "remote-async-job-discard").length, 1);
          assert.match(container.textContent, /待主控回收产物/);
          assert.doesNotMatch(container.textContent, /已取消该后台长作业/);
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // BULL-03(c) + BULL-10: Legacy remote node shows async-job-v1 upgrade notice; mount removal is not overwritten by slower refreshAll
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call" && params.method === "remote.env.job.list") {
            throw { code: "REMOTE_FEATURE_UNSUPPORTED", message: "missing async-job-v1" };
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];

        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-remote-async-jobs-unsupported") === "true").length,
            1,
            "legacy remote node missing async-job-v1 must show upgrade notice",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // BULL-10: Overlapping slow refreshAll must not resurrect a removed authorizedAssetMount
      await withFakeDom(async ({ container }) => {
        const baseStatus: RemoteGatewayStatus = {
          enabled: true,
          hostAlias: "Studio Mac",
          listenHost: "0.0.0.0",
          privateNet: [],
          allowSecretReveal: false,
          allowEnvBorrow: true,
          hostId: "hk_host_00000000000000000000000000000001",
          hostSigningPublicKey: "ed25519-pub",
          endpoints: { lan: [], privateNet: [] },
          relayState: "unconfigured",
          mdnsActive: false,
          osSandboxSupported: true,
          authorizedAssetMounts: { shots: { hostPath: "/Volumes/Shots", mode: "ro" } },
        };
        let getCount = 0;
        let releaseSlowReconnectGet: (() => void) | null = null;
        const { bridge, emit } = makeRemoteBridge({
          capabilities: { container: "electron", runtimeLocation: "local" },
          status: baseStatus,
          onConfigGet: () => {
            getCount += 1;
            if (getCount === 1) return baseStatus;
            return new Promise<RemoteGatewayStatus>((resolve) => {
              releaseSlowReconnectGet = () => resolve(baseStatus);
            });
          },
          onConfigUpdate: () => ({ ...baseStatus, authorizedAssetMounts: {} }),
        });
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-asset-mount-key") === "shots").length, 1);

          // Trigger reconnect refreshAll whose config.get hangs with stale `shots`
          await act(async () => {
            emit("throne.reconnected", {});
            await flushMicrotasks(4);
          });
          // Remove `shots` while reconnect refreshAll is still in flight
          const removeBtn = container.findAll((el) => el.getAttribute("data-action") === "remote-asset-mount-remove")[0]!;
          await act(async () => {
            (getReactProps(removeBtn)?.onClick as () => void)();
            await flushMicrotasks(8);
          });
          assert.equal(container.findAll((el) => el.getAttribute("data-asset-mount-key") === "shots").length, 0);

          // Slow reconnect refreshAll finishes with stale `shots` -> MUST NOT resurrect it!
          await act(async () => {
            releaseSlowReconnectGet?.();
            await flushMicrotasks(10);
          });
          assert.equal(
            container.findAll((el) => el.getAttribute("data-asset-mount-key") === "shots").length,
            0,
            "stale config.get from earlier refreshAll must not overwrite newer mount deletion",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });

      // Track 1 real RemoteJobRecord contract normalization from hikoo.as-ai-has-written remote.jobs.list,
      // including remote web client where gateway blocks delegated remote.env.job.list with FORBIDDEN.
      await withFakeDom(async ({ container }) => {
        const { bridge } = makeRemoteBridge({
          capabilities: { container: "web", runtimeLocation: "remote" },
          status: { enabled: true, allowEnvBorrow: true },
        });
        const origInvoke = bridge.invoke.bind(bridge);
        bridge.invoke = (async <T,>(method: string, params: Record<string, unknown> = {}) => {
          if (method === "throne.call") {
            if (params.method === "remote.env.job.list") {
              throw { code: "FORBIDDEN", message: "Use an authenticated group member to invoke this operation." };
            }
            if (params.pluginId === "hikoo.as-ai-has-written" && params.method === "remote.jobs.list") {
              return [
                {
                  workspaceId: "ws-film",
                  memberId: "render-worker",
                  hostId: "hk_host_00000000000000000000000000000002",
                  jobId: "job-real-ledger-1",
                  callerScope: "ws-film:render-worker",
                  state: "collect_failed",
                  outputPaths: ["renders/shot01.mp4"],
                  collectChanges: false,
                  submittedAt: "2026-12-31T09:00:00.000Z",
                  deadlineAt: "2026-12-31T13:00:00.000Z",
                  error: "output checksum mismatch",
                },
              ] as T;
            }
          }
          return origInvoke<T>(method, params);
        }) as UiBridge["invoke"];
        const root = createRoot(container as unknown as Element);
        try {
          await act(async () => {
            root.render(
              createElement(UiBridgeProvider, {
                bridge,
                scrollbars: "native",
                children: createElement(PaperToastProvider, null, createElement(RemoteSettingsTab, { active: true })),
              }),
            );
            await flushMicrotasks(10);
          });
          const card = container.findAll((el) => el.getAttribute("data-async-job-id") === "job-real-ledger-1")[0];
          assert.ok(card, "real Track 1 RemoteJobRecord without nested summary must render on remote viewer");
          assert.equal(card.getAttribute("data-async-job-source"), "hub");
          assert.match(card.textContent, /job-real-ledger-1/);
          assert.equal(card.findAll((el) => el.getAttribute("data-action") === "remote-async-job-cancel").length, 0);
          assert.equal(card.findAll((el) => el.getAttribute("data-action") === "remote-async-job-discard").length, 0);
          assert.equal(
            container.findAll((el) => /无权执行|FORBIDDEN|authenticated group member/.test(el.textContent)).length,
            0,
            "delegated FORBIDDEN on remote.env.job.list must not show error banner on remote web viewer",
          );
        } finally {
          await act(async () => {
            root.unmount();
          });
        }
      });
    } finally {
      i18n.set(prevLocale);
    }
  });
});
