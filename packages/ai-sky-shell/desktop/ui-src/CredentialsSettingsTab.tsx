import { useCallback, useEffect, useRef, useState } from "react";
import { tr } from "@hikoo-core/ai-weaver-ui";
import {
  Button,
  Notice,
  formatVortexError,
  usePaperToast,
  useUiBridge,
  useUiEvent,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import {
  extractMcpConfigSecretRefs,
  summarizeCredentialsCatalog,
  type CredentialsCatalogSummary,
  type ExternalGatewaySecretStatusItem,
  type McpPreviewResponse,
  type McpSecretStatusItem,
  type ReferencedMcpBinding,
} from "./credentials-model.js";
import {
  ExternalGatewayKeysSection,
  type ExternalGatewayKeyStatusState,
} from "./ExternalGatewayKeysSection.js";
import { McpSecretsSection } from "./McpSecretsSection.js";
import { PendingMcpSection, type McpBindingPreviewState } from "./PendingMcpSection.js";
import { coreCall } from "./types.js";

export type CredentialsFocusSection = "pending-mcp" | "mcp-secrets" | "external-gateways";

export interface CredentialsFocusRequest {
  seq: number;
  itemId?: string;
  section?: CredentialsFocusSection;
}

export interface CredentialsSettingsTabProps {
  active: boolean;
  nodeId?: string;
  focusRequest?: CredentialsFocusRequest | null;
  onChanged?: () => void;
}

const EMPTY_SUMMARY: CredentialsCatalogSummary = {
  referencedBindings: [],
  mcpSecretGroups: [],
  externalGateways: [],
  unreferencedMcpCount: 0,
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function CredentialsSettingsTab({ active, nodeId, focusRequest, onChanged }: CredentialsSettingsTabProps) {
  useUiLocale();
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const activeNodeId = nodeId ?? bridge?.nodeId ?? "local";
  const activeNodeIdRef = useRef(activeNodeId);
  activeNodeIdRef.current = activeNodeId;

  const [summary, setSummary] = useState<CredentialsCatalogSummary>(EMPTY_SUMMARY);
  const hasLoadedRef = useRef(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [previews, setPreviews] = useState<Record<string, McpBindingPreviewState>>({});
  const [mcpSecretConfigured, setMcpSecretConfigured] = useState<Record<string, boolean>>({});
  const [extGwStatusById, setExtGwStatusById] = useState<Record<string, ExternalGatewayKeyStatusState>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const setFeedback = useCallback(
    (msg: string) => {
      if (msg) toast.push({ tone: "ok", text: msg });
    },
    [toast],
  );
  const [highlightedTarget, setHighlightedTarget] = useState<{ itemId: string; section: CredentialsFocusSection } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const lastScrolledSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setLoadError("");
    try {
      const catalogRes = await coreCall<{ resources?: unknown[] }>(bridge, "resources.list", {});
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const nextSummary = summarizeCredentialsCatalog(Array.isArray(catalogRes?.resources) ? catalogRes.resources : []);
      hasLoadedRef.current = true;
      setLoadedOnce(true);
      setSummary(nextSummary);

      const previewTasks = nextSummary.referencedBindings
        .filter((b) => !b.harnessMissing)
        .map(async (b) => {
          try {
            const preview = await coreCall<McpPreviewResponse>(bridge, "mcp.preview", {
              mcpId: b.mcpId,
              harnessId: b.harnessId,
            });
            return [b.bindingKey, { preview }] as const;
          } catch (err) {
            return [b.bindingKey, { error: formatVortexError(err) }] as const;
          }
        });

      const previewEntries = await Promise.all(previewTasks);
      if (!mountedRef.current || seq !== reqSeqRef.current) return;

      // D1-2: Union declared $secret keys from both catalog and live mcp.preview.target.config so
      // vault status always reflects the exact preview snapshot being reviewed and signed.
      const secretRefsByMcp = new Map<string, Map<string, string>>();
      for (const group of nextSummary.mcpSecretGroups) {
        const refMap = new Map<string, string>();
        for (const ref of group.secretRefs) refMap.set(ref.key, ref.secretRef);
        secretRefsByMcp.set(group.mcpId, refMap);
      }
      for (const [bindingKey, state] of previewEntries) {
        if (!("preview" in state) || !state.preview?.target?.config) continue;
        const binding = nextSummary.referencedBindings.find((b) => b.bindingKey === bindingKey);
        if (!binding) continue;
        const previewRefs = extractMcpConfigSecretRefs(state.preview.target.config);
        if (previewRefs.length === 0) continue;
        let refMap = secretRefsByMcp.get(binding.mcpId);
        if (!refMap) {
          refMap = new Map<string, string>();
          secretRefsByMcp.set(binding.mcpId, refMap);
        }
        for (const ref of previewRefs) refMap.set(ref.key, ref.secretRef);
      }

      const mcpSecretTasks = [...secretRefsByMcp.entries()].map(async ([mcpId, refMap]) => {
        const entries = [...refMap.entries()];
        try {
          const rows = await coreCall<McpSecretStatusItem[]>(bridge, "mcp.secrets.status", {
            mcpId,
            keys: entries.map(([key]) => key),
          });
          const configuredMap = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.key, Boolean(row.configured)]));
          return entries.map(([key, secretRef]) => [secretRef, Boolean(configuredMap.get(key))] as const);
        } catch {
          return entries.map(([, secretRef]) => [secretRef, false] as const);
        }
      });

      const keyedExtIds = nextSummary.externalGateways
        .filter((gw) => Boolean(gw.apiKeySecretRef))
        .map((gw) => gw.id);
      const extTask = keyedExtIds.length
        ? coreCall<ExternalGatewaySecretStatusItem[]>(bridge, "gateway.external.secrets.status", {
            gatewayIds: keyedExtIds,
          }).catch(() => [] as ExternalGatewaySecretStatusItem[])
        : Promise.resolve([] as ExternalGatewaySecretStatusItem[]);

      const [mcpSecretBatches, extRows] = await Promise.all([
        Promise.all(mcpSecretTasks),
        extTask,
      ]);

      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      setPreviews(Object.fromEntries(previewEntries));
      setMcpSecretConfigured(Object.fromEntries(mcpSecretBatches.flat()));
      setExtGwStatusById(
        Object.fromEntries(
          (Array.isArray(extRows) ? extRows : []).map((row) => [
            row.gatewayId,
            {
              configured: Boolean(row.configured),
              destinationChanged: Boolean(row.destinationChanged),
            },
          ]),
        ),
      );
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return;
      const msg = formatVortexError(err);
      if (hasLoadedRef.current) {
        toast.push({ id: "sky-cred-refresh-err", tone: "error", text: msg });
      } else {
        setLoadError(msg);
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setLoading(false);
        setLoadedOnce(true);
      }
    }
  }, [bridge, toast]);

  useEffect(() => {
    // W3-B05: Switching configuration node resets cached catalog/errors and fences in-flight fetches.
    reqSeqRef.current += 1;
    hasLoadedRef.current = false;
    setSummary(EMPTY_SUMMARY);
    setPreviews({});
    setMcpSecretConfigured({});
    setExtGwStatusById({});
    setLoadError("");
    setLoadedOnce(false);
    setLoading(true);
    setHighlightedTarget(null);
  }, [activeNodeId]);

  useEffect(() => {
    if (!active) return;
    if (!bridge) {
      setLoading(false);
      setLoadedOnce(true);
      return;
    }
    void refresh();
  }, [active, activeNodeId, bridge, refresh]);

  useUiEvent("opendata.changed", () => {
    if (!active || !bridge) return;
    void refresh();
  });

  useEffect(() => {
    if (!active || !focusRequest?.itemId || loading) return;
    if (lastScrolledSeqRef.current === focusRequest.seq) return;
    const container = rootRef.current;
    if (!container) return;
    const targetId = focusRequest.itemId;
    const sectionOrder: CredentialsFocusSection[] = focusRequest.section
      ? [focusRequest.section]
      : ["external-gateways", "pending-mcp", "mcp-secrets"];
    let matched: HTMLElement | null = null;
    let matchedSection: CredentialsFocusSection | null = null;
    for (const sec of sectionOrder) {
      const nodes = container.querySelectorAll<HTMLElement>(`[data-cred-section="${sec}"] [data-cred-item]`);
      for (const node of nodes) {
        if (node.dataset.credItem === targetId) {
          matched = node;
          matchedSection = sec;
          break;
        }
      }
      if (matched) break;
    }
    if (!matched || !matchedSection) return;
    lastScrolledSeqRef.current = focusRequest.seq;
    setHighlightedTarget({ itemId: targetId, section: matchedSection });
    if (typeof matched.scrollIntoView === "function") {
      matched.scrollIntoView({
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
    const timer = window.setTimeout(() => {
      setHighlightedTarget((cur) => (cur?.itemId === targetId && cur.section === matchedSection ? null : cur));
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [active, focusRequest, loading, summary]);

  const assertNodeReadyForWrite = useCallback(
    (expectedNodeId: string) => {
      if (!loadedOnce || Boolean(loadError) || activeNodeIdRef.current !== expectedNodeId) {
        throw new Error(tr("sky.settings.credNodeNotReadyErr", "当前节点凭据尚未加载完成，请稍后重试。"));
      }
    },
    [loadError, loadedOnce],
  );

  const handleConfirmMcp = useCallback(
    async (binding: ReferencedMcpBinding, digest: string, values: Record<string, string>) => {
      if (!bridge) return;
      assertNodeReadyForWrite(activeNodeId);
      await coreCall(bridge, "mcp.confirm", {
        mcpId: binding.mcpId,
        harnessId: binding.harnessId,
        digest,
        ...(Object.keys(values).length > 0 ? { values } : {}),
      });
      if (!mountedRef.current || activeNodeIdRef.current !== activeNodeId) return;
      setFeedback(
        tr("sky.settings.credMcpConfirmedToast", "已确认 MCP「{mcp}」与引擎「{harness}」的当前绑定摘要。", {
          mcp: binding.mcpName,
          harness: binding.harnessName,
        }),
      );
      await refresh();
      onChanged?.();
    },
    [activeNodeId, assertNodeReadyForWrite, bridge, onChanged, refresh, setFeedback],
  );

  const handleSaveMcpSecret = useCallback(
    async (mcpId: string, key: string, value: string) => {
      if (!bridge) return;
      assertNodeReadyForWrite(activeNodeId);
      await coreCall(bridge, "mcp.secrets.set", { mcpId, key, value });
      if (!mountedRef.current || activeNodeIdRef.current !== activeNodeId) return;
      setFeedback(
        tr("sky.settings.credSecretSavedToast", "已加密保存「{key}」至核心保险库。", { key }),
      );
      await refresh();
      onChanged?.();
    },
    [activeNodeId, assertNodeReadyForWrite, bridge, onChanged, refresh, setFeedback],
  );

  const handleDeleteMcpSecret = useCallback(
    async (mcpId: string, key: string) => {
      if (!bridge) return;
      assertNodeReadyForWrite(activeNodeId);
      await coreCall(bridge, "mcp.secrets.delete", { mcpId, key });
      if (!mountedRef.current || activeNodeIdRef.current !== activeNodeId) return;
      setFeedback(
        tr("sky.settings.credSecretClearedToast", "已从核心保险库清除「{key}」。", { key }),
      );
      await refresh();
      onChanged?.();
    },
    [activeNodeId, assertNodeReadyForWrite, bridge, onChanged, refresh, setFeedback],
  );

  const handleSaveExternalGatewayKey = useCallback(
    async (gatewayId: string, value: string) => {
      if (!bridge) return;
      assertNodeReadyForWrite(activeNodeId);
      await coreCall(bridge, "gateway.external.secrets.set", { gatewayId, value });
      if (!mountedRef.current || activeNodeIdRef.current !== activeNodeId) return;
      setFeedback(
        tr("sky.settings.credExtGwSavedToast", "已加密保存外部网关「{id}」的 API 密钥。", { id: gatewayId }),
      );
      await refresh();
      onChanged?.();
    },
    [activeNodeId, assertNodeReadyForWrite, bridge, onChanged, refresh, setFeedback],
  );

  const handleDeleteExternalGatewayKey = useCallback(
    async (gatewayId: string) => {
      if (!bridge) return;
      assertNodeReadyForWrite(activeNodeId);
      await coreCall(bridge, "gateway.external.secrets.delete", { gatewayId });
      if (!mountedRef.current || activeNodeIdRef.current !== activeNodeId) return;
      setFeedback(
        tr("sky.settings.credExtGwClearedToast", "已清除外部网关「{id}」的 API 密钥。", { id: gatewayId }),
      );
      await refresh();
      onChanged?.();
    },
    [activeNodeId, assertNodeReadyForWrite, bridge, onChanged, refresh, setFeedback],
  );

  const effectiveLoading = loading || (active && Boolean(bridge) && !loadedOnce);

  return (
    <div className="paper-scroll-body" ref={rootRef}>
      <div className="paper-settings sp-standalone-settings sky-cred-root" data-settings-panel="credentials">
        <div className="sky-cred-toolbar">
          <p className="sky-cred-toolbar-note">
            {tr(
              "sky.settings.credToolbarNote",
              "所有安全签认与凭据均由核心保险库独立保管；卸载官方工具插件后，仍可在此完成 MCP 签认及密钥管理。",
            )}
          </p>
          <Button
            size="small"
            variant="quiet"
            busy={loading}
            disabled={!bridge || loading}
            data-action="refresh-credentials"
            onClick={() => void refresh()}
          >
            {tr("sky.settings.credRefreshBtn", "刷新状态")}
          </Button>
        </div>

        {loadError && <Notice tone="error" text={loadError} />}

        <PendingMcpSection
          key={`pending:${activeNodeId}`}
          scopeKey={activeNodeId}
          bindings={summary.referencedBindings}
          previews={previews}
          mcpSecretConfigured={mcpSecretConfigured}
          unreferencedMcpCount={summary.unreferencedMcpCount}
          loading={effectiveLoading}
          focusItemId={highlightedTarget?.section === "pending-mcp" ? highlightedTarget.itemId : null}
          onConfirm={handleConfirmMcp}
        />

        <McpSecretsSection
          key={`mcp:${activeNodeId}`}
          scopeKey={activeNodeId}
          groups={summary.mcpSecretGroups}
          configuredByRef={mcpSecretConfigured}
          loading={effectiveLoading}
          focusItemId={highlightedTarget?.section === "mcp-secrets" ? highlightedTarget.itemId : null}
          onSaveSecret={handleSaveMcpSecret}
          onDeleteSecret={handleDeleteMcpSecret}
        />

        <ExternalGatewayKeysSection
          key={`extgw:${activeNodeId}`}
          scopeKey={activeNodeId}
          gateways={summary.externalGateways}
          statusByGatewayId={extGwStatusById}
          loading={effectiveLoading}
          focusItemId={
            highlightedTarget?.section === "external-gateways"
              ? highlightedTarget.itemId
              : focusRequest?.section === "pending-mcp" || focusRequest?.section === "mcp-secrets"
                ? null
                : focusRequest?.itemId
          }
          focusSeq={
            focusRequest?.section === "pending-mcp" || focusRequest?.section === "mcp-secrets"
              ? 0
              : (focusRequest?.seq ?? 0)
          }
          onSaveKey={handleSaveExternalGatewayKey}
          onDeleteKey={handleDeleteExternalGatewayKey}
        />
      </div>
    </div>
  );
}
