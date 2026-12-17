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
    : isIdentityPkg ? (en ? "Identity ID" : "身份 ID")
      : isProviderPkg ? (en ? "Gateway ID" : "网关 ID")
        : pkg.type === "group_template" ? (en ? "Template ID" : "模板 ID")
          : pkg.type === "secretary_template" ? (en ? "Secretary ID" : "秘书 ID")
            : (en ? "Local resource ID" : "本地资源 ID");
  const optionalLocalId = tiered || pkg.type === "skill" || pkg.type === "mcp" || isIdentityPkg;
  const bp = pkg.browserProfile;
  const switchLocalId = (nextId: string) => onChange({ ...options, localIds: { ...options.localIds, [id]: nextId } });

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
      {bp && (() => {
        const priorDesc = bp.priorMarketId
          ? (en ? `another template (${bp.priorMarketId})` : `其他模板（${bp.priorMarketId}）`)
          : (en ? "a local or unknown identity" : "来源未知或本机自建身份");
        return (
          <div className={bp.status === "collision-confirm-required" ? "market-issue" : "market-field-note"} role="status">
            {bp.status === "reused-same-origin" && (
              <span>{en ? <>Will reuse existing browser profile <code>{bp.localId}</code> from this template.</> : <>将复用本机残留的 <code>{bp.localId}</code> 浏览器资料（保留原网页登录态）。</>}</span>
            )}
            {bp.status === "auto-isolated" && (
              <span>{en ? <>Existing browser profile <code>{bp.collidedLocalId}</code> belongs to {priorDesc}; automatically isolated to <code>{bp.localId}</code>.</> : <>本机已有{priorDesc}残留的 <code>{bp.collidedLocalId}</code> 浏览器资料，已自动改用全新 ID <code>{bp.localId}</code>。</>}</span>
            )}
            {bp.status === "collision-confirm-required" && (
              <span>{en ? <>Existing browser profile <code>{bp.localId}</code> belongs to {priorDesc}. Confirm reuse or switch to a new local ID.</> : <>本机已有{priorDesc}残留的 <code>{bp.localId}</code> 浏览器资料。请确认复用，或改用全新 ID 隔离。</>}</span>
            )}
            {bp.status === "reused-confirmed" && (
              <span>{en ? <>Confirmed reuse of existing browser profile <code>{bp.localId}</code>.</> : <>已确认复用本机残留的 <code>{bp.localId}</code> 浏览器资料。</>}</span>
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
    </div>
  );
}
