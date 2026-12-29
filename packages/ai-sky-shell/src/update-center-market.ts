import {
  classifyMarketUpgradeSafety, isVortexError, MARKET_CAPABILITY,
  type PluginStatus, type RpcCallContext, type UpdateCenterMarketBatchResult,
  type UpdateCenterMarketSingleResult, type UpdateCenterMarketSnapshot,
} from "@hikoo-core/ai-law-contracts";
import { SerialQueue } from "@hikoo-core/ai-tide-core";

export interface MarketUpdateThrone {
  listPlugins(): Promise<PluginStatus[]> | PluginStatus[];
  call(id: string, method: string, params: Record<string, unknown>, context: RpcCallContext): Promise<unknown>;
}

const hostContext: RpcCallContext = { callerId: "host", callerKind: "host", windowKind: "host" };
type UpdatableCopy = Parameters<typeof classifyMarketUpgradeSafety>[0];
type UpgradePreview = Parameters<typeof classifyMarketUpgradeSafety>[1];
type AdoptedCopy = Omit<UpdatableCopy, "update"> & { update?: UpdatableCopy["update"] };
type MarketCall = (method: string, params: Record<string, unknown>) => Promise<unknown>;
type MarketCatalog = { call: MarketCall; copies: UpdatableCopy[] };

async function previewUpgrade(call: MarketCall, copy: UpdatableCopy) {
  const request = { ...copy.update, options: { localIds: { [copy.update.id]: copy.localId } } };
  try {
    const preview = await call("market.preview", request) as UpgradePreview;
    const item = classifyMarketUpgradeSafety(copy, preview);
    if (item.batchEligible && !item.previewId) {
      item.batchEligible = false;
      item.requiresManualReason = "preview-failed";
    }
    return { request, item };
  } catch {
    return { request, item: classifyMarketUpgradeSafety(copy) };
  }
}

async function updateCopy(call: MarketCall, copy: UpdatableCopy): Promise<UpdateCenterMarketSingleResult> {
  const { item, request } = await previewUpgrade(call, copy);
  const id = { type: item.type, localId: item.localId, marketId: item.marketId };
  if (!item.batchEligible || !item.previewId) {
    return { ...id, ok: false, requiresManual: true, reason: item.requiresManualReason ?? "preview-failed" };
  }
  try {
    const result = await call("market.install", { ...request, previewId: item.previewId }) as
      { ok: true } | { ok: false; error: { code: string; message: string } } | undefined;
    if (result?.ok === true) return { ...id, ok: true, version: copy.update.version };
    return { ...id, ok: false, errorCode: result?.error?.code ?? "INSTALL_FAILED", message: result?.error?.message };
  } catch (error) {
    const errorCode = isVortexError(error) ? error.details?.code ?? error.code : "INSTALL_FAILED";
    return { ...id, ok: false, errorCode };
  }
}

export class UpdateCenterMarketService {
  private readonly queue = new SerialQueue();
  private snapshot: UpdateCenterMarketSnapshot = { items: [] };

  constructor(private readonly options: {
    throne?: MarketUpdateThrone;
    onChange?: (snapshot: UpdateCenterMarketSnapshot) => void;
  }) {}

  getSnapshot(): UpdateCenterMarketSnapshot {
    return this.snapshot;
  }

  refresh({ refreshCatalog = false }: { refreshCatalog?: boolean } = {}): Promise<UpdateCenterMarketSnapshot> {
    return this.queue.run(async () => this.publishCatalog(await this.loadCatalog(refreshCatalog)));
  }

  updateOne(params: {
    type: string;
    localId: string;
    marketId: string;
    version: string;
    commit: string;
  }): Promise<UpdateCenterMarketSingleResult> {
    return this.queue.run(async () => {
      const { type, localId, marketId, version, commit } = params;
      const catalog = await this.loadCatalog();
      const copy = catalog?.copies.find(row => row.type === type && row.localId === localId &&
        row.update.id === marketId && row.update.version === version && row.update.commit === commit);
      if (!catalog || !copy) {
        await this.publishCatalog(catalog);
        return { type, localId, marketId, ok: false, requiresManual: true, reason: catalog ? "not-ready" : "preview-failed" };
      }
      const result = await updateCopy(catalog.call, copy);
      await this.publishCatalog(await this.loadCatalog());
      return result;
    });
  }

  updateAllSafe(): Promise<UpdateCenterMarketBatchResult> {
    return this.queue.run(async () => {
      const result: UpdateCenterMarketBatchResult = { updated: [], skippedModified: [], skippedManual: [], failed: [] };
      const catalog = await this.loadCatalog();
      if (!catalog) {
        await this.publishCatalog();
        return result;
      }
      for (const copy of catalog.copies) {
        const outcome = await updateCopy(catalog.call, copy);
        const id = { localId: copy.localId, marketId: copy.update.id };
        if (outcome.ok) result.updated.push({ ...id, version: copy.update.version });
        else if (outcome.reason === "modified") result.skippedModified.push(id);
        else if (outcome.reason) result.skippedManual.push({ ...id, reason: outcome.reason });
        else result.failed.push({ ...id, errorCode: outcome.errorCode, message: outcome.message });
      }
      await this.publishCatalog(await this.loadCatalog());
      return result;
    });
  }

  private async loadCatalog(refresh = false): Promise<MarketCatalog | undefined> {
    const { throne } = this.options;
    if (!throne) return;
    try {
      const providerId = (await throne.listPlugins()).find(plugin => plugin.privileges?.includes("market") &&
        plugin.capabilities.some(capability => capability.name === MARKET_CAPABILITY))?.id;
      if (!providerId) return;
      const call: MarketCall = (method, params) => throne.call(providerId, method, params, hostContext);
      const view = await call("market.adopted.list", { refresh }) as { copies: AdoptedCopy[]; catalogUnavailable?: boolean };
      if (view?.catalogUnavailable || !Array.isArray(view?.copies)) return;
      const copies = view.copies.flatMap(copy => copy?.update ? [{ ...copy, update: copy.update }] : []);
      return { call, copies };
    } catch {
      return undefined;
    }
  }

  private async publishCatalog(catalog?: MarketCatalog): Promise<UpdateCenterMarketSnapshot> {
    if (catalog) {
      const items = await Promise.all(catalog.copies.map(async copy => (await previewUpgrade(catalog.call, copy)).item));
      this.snapshot = { items, checkedAt: new Date().toISOString() };
    } else {
      this.snapshot = { items: [], catalogUnavailable: true };
    }
    try {
      this.options.onChange?.(this.snapshot);
    } catch {
      // The notification can race with the window closing.
    }
    return this.snapshot;
  }
}
