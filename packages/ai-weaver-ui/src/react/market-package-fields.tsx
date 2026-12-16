import { useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { ResourceIdField } from "./resource-id-field.js";
import type { MarketOptions, MarketPackage } from "./market-preview-model.js";

interface Props {
  pkg: MarketPackage;
  options: MarketOptions;
  onChange: (options: MarketOptions) => void;
}

export function MarketPackageFields({ pkg, options, onChange }: Props) {
  const en = useUiLocale().startsWith("en");
  const { id } = pkg;
  if (pkg.type === "harness_adapter" || pkg.type === "channel") return null;

  const tiered = Boolean(pkg.tiers?.length);
  const actualTarget = pkg.targets.length === 1 ? pkg.targets[0].id : "";
  const isIdentityPkg = pkg.type === "identity_template" || Boolean(pkg.identity);
  const isProviderPkg = pkg.type === "provider_preset" || Boolean(pkg.provider);
  const idFieldLabel = tiered
    ? (en ? "Local ID prefix (optional)" : "档位本地 ID 前缀（可选）")
    : isIdentityPkg
      ? (en ? "Identity ID" : "身份 ID")
      : isProviderPkg
        ? (en ? "Gateway ID" : "网关 ID")
        : pkg.type === "group_template"
          ? (en ? "Template ID" : "模板 ID")
          : pkg.type === "secretary_template"
            ? (en ? "Secretary ID" : "秘书 ID")
            : (en ? "Local resource ID" : "本地资源 ID");
  const optionalLocalId = tiered || pkg.type === "skill" || pkg.type === "mcp" || isIdentityPkg;
  const localSetupHint = isIdentityPkg
    ? (en
      ? "Downloads directly to your machine. Bind a local AI engine, model, or gateway afterward in Path of AI."
      : "下载后原样落盘到本机，可直接在「命途」绑定本机 AI 引擎、模型或网关。")
    : isProviderPkg
      ? (en
        ? "Downloads directly to Gate of AI. Add your API key or adjust protocol afterward in Gate of AI."
        : "一键落盘到本机，安装后可在「万径通」填写 API Key 或调整接入协议。")
      : pkg.type === "group_template"
        ? (en
          ? "Downloads directly to Templates. Review role bindings and recommendations afterward in Templates."
          : "下载后原样落盘到「模板」，可在模板页查看「模板推荐」并按需完成席位绑定。")
        : pkg.type === "secretary_template"
          ? (en
            ? "Downloads disabled by default. Configure the bound identity and enable afterward in Secretary."
            : "下载后默认停用，可在「秘书」页绑定或配置对应身份后再启用。")
          : null;

  return (
    <div className="market-fields">
      <ResourceIdField
        label={idFieldLabel}
        value={options.localIds?.[id] ?? (tiered ? "" : actualTarget)}
        required={!optionalLocalId}
        placeholder={tiered ? (en ? "Leave empty to keep each tier's default ID" : "留空沿用各档位的本地 ID") : undefined}
        resetKey={id}
        onChange={(nextId) => {
          const localIds = { ...options.localIds, [id]: nextId };
          if (optionalLocalId && !nextId) delete localIds[id];
          onChange({ ...options, localIds });
        }}
      />
      {pkg.browserProfile && (() => {
        const bp = pkg.browserProfile;
        const priorDesc = bp.priorMarketId
          ? (en ? `another template (${bp.priorMarketId})` : `其他模板（${bp.priorMarketId}）`)
          : (en ? "a local or unknown identity" : "来源未知或本机自建身份");
        const switchLocalId = (nextId: string) => onChange({ ...options, localIds: { ...options.localIds, [id]: nextId } });
        return (
          <div className={bp.status === "collision-confirm-required" ? "market-issue" : "market-field-note"} role="status">
            {bp.status === "reused-same-origin" && (
              <span>
                {en
                  ? <>Will reuse existing browser profile <code>{bp.localId}</code> from this template (keeps web logins).</>
                  : <>将复用本机残留的 <code>{bp.localId}</code> 浏览器资料（上次由同一模板安装，保留原网页登录态）。</>}
              </span>
            )}
            {bp.status === "auto-isolated" && (
              <span>
                {en
                  ? <>Existing browser profile <code>{bp.collidedLocalId}</code> belongs to {priorDesc}; automatically isolated to <code>{bp.localId}</code>.</>
                  : <>本机已有{priorDesc}残留的 <code>{bp.collidedLocalId}</code> 浏览器资料；为避免误继承旧登录态，已自动改用全新 ID <code>{bp.localId}</code>。</>}
              </span>
            )}
            {bp.status === "collision-confirm-required" && (
              <span>
                {en
                  ? <>Existing browser profile <code>{bp.localId}</code> belongs to {priorDesc}. Confirm reuse below or switch to a new local ID.</>
                  : <>本机已有{priorDesc}残留的 <code>{bp.localId}</code> 浏览器资料。请确认复用，或改用全新 ID 隔离浏览器资料。</>}
              </span>
            )}
            {bp.status === "reused-confirmed" && (
              <span>
                {en
                  ? <>Confirmed reuse of existing browser profile <code>{bp.localId}</code>.</>
                  : <>已确认复用本机残留的 <code>{bp.localId}</code> 浏览器资料（保留原网页登录态）。</>}
              </span>
            )}
            {bp.suggestedLocalId && bp.status !== "auto-isolated" && (
              <div className="market-field-actions">
                <Button size="small" variant="quiet" onClick={() => switchLocalId(bp.suggestedLocalId!)}>
                  {en ? `Use new ID (${bp.suggestedLocalId})` : `改用全新 ID（${bp.suggestedLocalId}）`}
                </Button>
              </div>
            )}
          </div>
        );
      })()}
      {localSetupHint && <p className="market-field-note">{localSetupHint}</p>}
    </div>
  );
}
