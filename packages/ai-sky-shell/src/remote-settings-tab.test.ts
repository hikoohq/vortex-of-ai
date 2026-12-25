import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act, createElement, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_UI_PREFERENCES,
  RUNTIME_ACTIVITY_CHANGED_EVENT,
  SHELL_RUNTIME_CHANGED_EVENT,
  type RemoteDeviceStatus,
  type RemoteGatewayStatus,
  type RemotePairingResult,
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
      'export { RuntimeSwitcherControl } from "./RuntimeSwitcherControl.tsx";\n' +
      'export { FeedbackView } from "./FeedbackView.tsx";',
  );
  return loadedPromise;
}

function makeRemoteBridge(options: {
  locale?: "zh-CN" | "en";
  capabilities?: Partial<ShellCapabilities>;
  status?: Partial<RemoteGatewayStatus>;
  devices?: RemoteDeviceStatus[];
  runtimeState?: ShellRuntimeState;
  onRuntimeSwitch?: (target: string) => Promise<unknown> | unknown;
  onRuntimeCancelSwitch?: () => Promise<unknown> | unknown;
  onRuntimePair?: (code: string) => Promise<unknown> | unknown;
  onConfigGet?: () => Promise<RemoteGatewayStatus> | RemoteGatewayStatus;
  onConfigUpdate?: (patch: Record<string, unknown>) => Promise<RemoteGatewayStatus> | RemoteGatewayStatus;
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
  const activity: RuntimeActivityStatus = {
    hasActiveWork: false,
    activeSessions: 0,
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
  let runtimeState: ShellRuntimeState = options.runtimeState ?? {
    activeTarget: {
      kind: caps.runtimeLocation,
      hostId: caps.runtimeLocation === "local" ? "local" : status.hostId,
      hostAlias: caps.runtimeLocation === "local" ? "Local" : status.hostAlias,
      platform: "darwin",
      status: "connected",
      tier: caps.runtimeLocation === "remote" ? "lan" : undefined,
    },
    capabilities: caps,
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
        if (options.onRuntimePair) return (await options.onRuntimePair(code)) as T;
        return { ok: true } as T;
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
          status = { ...status, ...(innerParams as Partial<RemoteGatewayStatus>) };
          return status as T;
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
          setRuntimeState({ ...revokedPayload, boundNodes: [] });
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
