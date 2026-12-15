import type { ReactNode } from "react";
import { Button } from "./controls.js";
import { Select } from "./inputs.js";
import type { MarketAuthMode, MarketGateway, MarketIdentityOptions, MarketOptions, MarketPreview, MarketPackage, MarketProtocol, MarketProviderOptions } from "./market-preview-model.js";
const Field = ({ label, children }: { label: string; children: ReactNode }) => <div className="sp-field"><span className="sp-field-label">{label}</span>{children}</div>;
const loginLabels = { harness: "沿用本机 AI 引擎登录", identity: "使用独立托管账号" };
const authLabels = { "api-key": "API 密钥", subscription: "账号订阅登录", none: "无需认证" };
const protocolLabels: Record<MarketProtocol, string> = { "openai-chat": "OpenAI 通用接口 (openai-chat)", "openai-responses": "OpenAI Responses (openai-responses)", "anthropic-messages": "Anthropic 接口 (anthropic-messages)" };
const gatewayLabel = (gateway: MarketGateway) => [gateway.name, gateway.protocol, gateway.authorized ? "已授权" : "待授权"].filter(Boolean).join(" · ");
interface Props { pkg: MarketPackage; gateways: MarketGateway[]; options: MarketOptions; effectiveOptions?: MarketPreview["effectiveOptions"]; onChange: (options: MarketOptions) => void }

export function MarketPackageFields({ pkg, gateways, options, effectiveOptions, onChange }: Props) {
  const { id, identity, provider } = pkg;
  const currentIdentity = options.identities?.[id] || {};
  const editedProvider = options.providers?.[id];
  const currentProvider = { ...effectiveOptions?.providers?.[id], ...editedProvider };
  const currentRoutes = options.routes?.[id] ?? effectiveOptions?.routes?.[id] ?? {};
  const tiered = Boolean(pkg.tiers?.length);
  const auth = currentProvider.authMode ?? provider?.defaultAuthMode;
  const updateIdentity = (change: MarketIdentityOptions) => onChange({
    ...options, identities: { ...options.identities, [id]: { ...currentIdentity, ...change } },
  });
  const updateProvider = (change: MarketProviderOptions) => onChange({
    ...options, providers: { ...options.providers, [id]: { ...editedProvider, ...change } },
  });
  const actualTarget = pkg.targets.length === 1 ? pkg.targets[0].id : "";
  const reasoning = currentIdentity.reasoningEffort ?? identity?.reasoningEffort ?? "";
  const model = currentIdentity.model ?? identity?.model ?? "";
  const gatewayId = currentIdentity.gatewayId === null ? "" : currentIdentity.gatewayId ?? identity?.gatewayId ?? "";
  const isIdentityPkg = pkg.type === "identity_template" || Boolean(identity);
  const isProviderPkg = pkg.type === "provider_preset" || Boolean(provider);
  const idFieldLabel = tiered
    ? "档位本地 ID 前缀（可选）"
    : isIdentityPkg
      ? "身份 ID"
      : isProviderPkg
        ? "网关 ID"
        : pkg.type === "group_template"
          ? "模板 ID"
          : pkg.type === "secretary_template"
            ? "秘书 ID"
            : "本地资源 ID";
  const effectiveLogin = identity ? (currentIdentity.login ?? identity.login) : undefined;
  const showLoginField = Boolean(
    identity &&
      effectiveLogin &&
      (identity.loginModes.length > 1 || !identity.loginModes.includes(effectiveLogin)),
  );
  if (pkg.type === "harness_adapter" || pkg.type === "channel") return null;
  return <div className="market-fields">
    <Field label={idFieldLabel}>
      <input className="sp-input sp-input--mono" value={options.localIds?.[id] ?? (tiered ? "" : actualTarget)}
        placeholder={tiered ? "留空沿用各档位的本地 ID" : undefined}
        onChange={e => {
          const localIds = { ...options.localIds, [id]: e.target.value };
          if ((tiered || pkg.type === "skill" || pkg.type === "mcp" || isIdentityPkg) && !e.target.value) delete localIds[id];
          onChange({ ...options, localIds });
        }} />
    </Field>
    {pkg.browserProfile && (() => {
      const bp = pkg.browserProfile;
      const priorDesc = bp.priorMarketId ? `其他模板（${bp.priorMarketId}）` : "来源未知或本机自建身份";
      const switchLocalId = (nextId: string) => onChange({ ...options, localIds: { ...options.localIds, [id]: nextId } });
      return <div className={bp.status === "collision-confirm-required" ? "market-issue" : "market-field-note"} role="status">
        {bp.status === "reused-same-origin" && (
          <span>将复用本机残留的 <code>{bp.localId}</code> 浏览器资料（上次由同一模板安装，保留原网页登录态）。</span>
        )}
        {bp.status === "auto-isolated" && (
          <span>本机已有{priorDesc}残留的 <code>{bp.collidedLocalId}</code> 浏览器资料；为避免误继承旧登录态，已自动改用全新 ID <code>{bp.localId}</code>。</span>
        )}
        {bp.status === "collision-confirm-required" && (
          <span>本机已有{priorDesc}残留的 <code>{bp.localId}</code> 浏览器资料。请在下方「安装前复核」勾选确认复用，或改用全新 ID 隔离浏览器资料。</span>
        )}
        {bp.status === "reused-confirmed" && (
          <span>已确认复用本机残留的 <code>{bp.localId}</code> 浏览器资料（保留原网页登录态）。</span>
        )}
        {bp.suggestedLocalId && bp.status !== "auto-isolated" && (
          <div style={{ marginTop: 6 }}>
            <Button size="small" variant="quiet" onClick={() => switchLocalId(bp.suggestedLocalId!)}>
              改用全新 ID（{bp.suggestedLocalId}）
            </Button>
          </div>
        )}
        {bp.status === "auto-isolated" && bp.collidedLocalId && (
          <div style={{ marginTop: 6 }}>
            <Button size="small" variant="quiet" onClick={() => switchLocalId(bp.collidedLocalId!)}>
              改回 {bp.collidedLocalId} 并复用旧资料
            </Button>
          </div>
        )}
      </div>;
    })()}
    {identity && <>
      <Field label="模型">
        <input className="sp-input" disabled={!identity.canOverrideModel} placeholder="跟随本机 AI 引擎默认"
          value={model} onChange={e => updateIdentity({ model: e.target.value })} />
      </Field>
      {!identity.canOverrideModel && (model || reasoning) && <Button size="small" onClick={() => updateIdentity({ model: "", reasoningEffort: "" })}>改用引擎默认模型与思考强度</Button>}
      <Field label="思考强度">
        {identity.reasoningEfforts?.length ? <Select
          ariaLabel="思考强度"
          value={reasoning}
          options={[
            { value: "", label: "跟随本机 AI 引擎默认" },
            ...identity.reasoningEfforts.map(v => ({ value: v, label: v })),
          ]}
          onChange={value => updateIdentity({ reasoningEffort: value })}
        /> : <input className="sp-input" value={reasoning} disabled={!identity.canOverrideModel} placeholder="跟随本机 AI 引擎默认"
          onChange={e => updateIdentity({ reasoningEffort: e.target.value })} />}
      </Field>
      {showLoginField && effectiveLogin && (
        <Field label="登录方式">
          <Select
            ariaLabel="登录方式"
            value={effectiveLogin}
            options={[
              ...(!identity.loginModes.includes(effectiveLogin)
                ? [{ value: effectiveLogin, label: "当前登录方式不可用", disabled: true }]
                : []),
              ...identity.loginModes.map(value => ({ value, label: loginLabels[value] })),
            ]}
            onChange={value => updateIdentity({ login: value as MarketIdentityOptions["login"] })}
          />
        </Field>
      )}
      <Field label="模型供给方式">
        <Select
          ariaLabel="模型供给方式"
          value={gatewayId}
          options={[
            { value: "", label: "沿用本机 AI 引擎登录（默认）" },
            ...(gatewayId && !gateways.some(g => g.id === gatewayId)
              ? [{ value: gatewayId, label: `${gatewayId} · 尚未登记`, disabled: true }]
              : []),
            ...gateways.map(g => ({ value: g.id, label: `万径通模型组 · ${gatewayLabel(g)}` })),
          ]}
          onChange={value => updateIdentity({ gatewayId: value || null })}
        />
      </Field>
      {identity.recommendedPermissionMode === "read-only" && <p className="market-field-note">模板建议执行权限：只读（更安全，安装时自动启用）。</p>}
      {(identity.recommendedPermissionMode === "edits" || identity.recommendedPermissionMode === "full-access") && (
        <label className="market-check"><input type="checkbox" checked={Boolean(identity.applyRecommendedPermission)}
          onChange={e => updateIdentity({ applyRecommendedPermission: e.target.checked })} />
          <span>采纳模板建议的执行权限（{identity.recommendedPermissionMode === "full-access" ? "全权限执行" : "允许编辑文件"}，默认保持本机安全档位）</span></label>
      )}
      <p className="market-field-note">
        {identity.protocol
          ? <>模板所需协议 <code>{identity.protocol}</code>；安装后可在「命途」调整模型、工具（Skill/MCP）或独立账号池。</>
          : "安装后可在「命途」继续挂载 Skill/MCP、调整提示词或切换独立官方账号池。"}
      </p>
    </>}
    {pkg.secretarySource?.recommendedGovernance && (pkg.secretarySource.recommendedGovernance.approvalMode === "auto-routine" || pkg.secretarySource.recommendedGovernance.approvalMode === "auto-all" || Object.values(pkg.secretarySource.recommendedGovernance.permissions ?? {}).some(Boolean)) && (
      <label className="market-check"><input type="checkbox" checked={Boolean(pkg.secretarySource.applyRecommendedGovernance)}
        onChange={e => onChange({ ...options, secretaries: { ...options.secretaries, [pkg.id]: { applyRecommendedGovernance: e.target.checked } } })} />
        <span>采纳模板建议的秘书审批与管控权限（默认安全手动审批，勾选后生效）</span></label>
    )}
    {provider && <>
      <Field label="接入协议">
        <Select
          ariaLabel="接入协议"
          value={currentProvider.protocol ?? provider.defaultProtocol}
          options={provider.supportedProtocols.map(value => ({ value, label: protocolLabels[value] ?? value }))}
          onChange={value => updateProvider({ protocol: value as MarketProtocol })}
        />
      </Field>
      <Field label="接口地址">
        <input className="sp-input" type="url" value={currentProvider.upstreamUrl ?? provider.defaultUpstreamUrl ?? ""}
          onChange={e => updateProvider({ upstreamUrl: e.target.value })} />
      </Field>
      <Field label="认证方式">
        <Select
          ariaLabel="认证方式"
          value={auth ?? ""}
          options={provider.authModes.map(value => ({ value, label: authLabels[value] }))}
          onChange={value => updateProvider({
            authMode: value as MarketAuthMode, apiKey: undefined, subscriptionTarget: undefined,
          })}
        />
      </Field>
      {auth === "api-key" && <Field label="API Key">
        <input className="sp-input" type="password" autoComplete="off" placeholder="选填，也可安装后在万径通填写" value={editedProvider?.apiKey ?? ""}
          onChange={e => updateProvider({ apiKey: e.target.value })} />
      </Field>}
      {auth === "subscription" && <Field label="订阅目标">
        <Select
          ariaLabel="订阅目标"
          value={currentProvider.subscriptionTarget ?? ""}
          options={[
            { value: "", label: "选择订阅目标" },
            ...provider.subscriptionTargets.map(value => ({ value: value.id, label: value.name })),
          ]}
          onChange={value => updateProvider({ subscriptionTarget: value })}
        />
      </Field>}
      <Field label="默认模型">
        <input className="sp-input" value={currentProvider.defaultModel ?? ""} onChange={e => updateProvider({ defaultModel: e.target.value })} />
      </Field>
    </>}
    {pkg.tiers?.map(tier => tier.routes.map(route => <Field key={tier.id + "/" + route.provider} label={tier.name + " · " + route.provider + " · " + route.model}>
      <Select
        ariaLabel={tier.name + " · " + route.provider + " · " + route.model}
        value={currentRoutes[tier.id]?.[route.provider] ?? ""}
        options={[
          { value: "", label: "选择路线供应商" },
          ...gateways.filter(g => g.entryKind !== "group" && g.entryKind !== "external").map(g => ({ value: g.id, label: gatewayLabel(g) })),
        ]}
        onChange={value => onChange({ ...options, routes: { ...options.routes, [id]: { ...currentRoutes,
          [tier.id]: { ...currentRoutes[tier.id], [route.provider]: value },
        } } })}
      />
    </Field>))}
  </div>;
}
