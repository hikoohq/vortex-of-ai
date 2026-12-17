import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasIdentityNamePlaceholder, resolveIdentityNameTemplate, summarizeSecretarySoul } from "@hikoo-core/ai-law-contracts";
import {
  AvatarBadge,
  AvatarValuePreview,
  isAvatarFieldPath,
  resolveAvatarSrc,
  shouldRenderAvatarPreview,
} from "./avatar-badge.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button } from "./controls.js";
import { formatVortexError } from "./errors.js";
import { DirectoryPickerField } from "./inputs.js";
import { PaperSelect } from "./paper-select.js";
import { usePaperToast } from "./paper-toast.js";
import { LightDialog } from "./surfaces.js";
import { blocksMarketAdoption, marketPin, marketTypeName } from "./market-model.js";
import { MarketPackageFields } from "./market-package-fields.js";
import { MarketReleaseNotice } from "./market-release-notice.js";
import { MarketOrgChartView } from "./market-org-chart-view.js";
import {
  sameMarketPin,
  type MarketChange,
  type MarketGroupTemplateSource,
  type MarketInstaller,
  type MarketInstallResult,
  type MarketMergeChoice,
  type MarketMergeFieldItem,
  type MarketOptions,
  type MarketPackage,
  type MarketPin,
  type MarketPluginRelease,
  type MarketPreview,
  type MarketPreviewRequest,
  type MarketRelease,
  type MarketTarget,
  type MarketUpgradeItem,
} from "./market-preview-model.js";

const actionLabels = { create: "新建", reuse: "沿用", replace: "更新" };
const actionLabelsEn = { create: "Create", reuse: "Reuse", replace: "Update" };

const targetKindLabels: Record<string, string> = {
  identity: "身份配置", "group-template": "项目组模板", secretary: "秘书配置",
  skill: "Skill 技能", mcp: "MCP 工具", gateway: "网关配置", plugin: "插件",
};

const fieldLabelsByKind: Record<string, Record<string, string>> = {
  identity: { id: "身份 ID", name: "显示名称", avatar: "头像", description: "说明", harness: "绑定本机 AI 引擎", model: "模型", reasoningEffort: "思考强度", accountId: "绑定官方账号", gateway: "模型网关", tools: "挂载工具与组合", systemPrompt: "系统提示词" },
  gateway: { id: "网关 ID", name: "显示名称", description: "简介说明", protocol: "接入协议", upstreamUrl: "上游地址", authMode: "认证方式", authHeader: "鉴权请求头", authPrefix: "鉴权前缀", headers: "自定义请求头", defaultModel: "默认模型", models: "模型映射", timeoutMs: "超时时间", strategy: "调度策略", routes: "成员供应商路线", virtualModels: "虚拟模型目录", failover: "故障转移策略" },
  mcp: { id: "MCP ID", name: "名称", description: "说明", transport: "传输方式", type: "传输方式", command: "可执行命令", args: "启动参数", cwd: "工作目录", env: "环境变量", url: "服务地址 URL", headers: "请求头" },
  skill: { id: "Skill ID", name: "显示名称", description: "说明" },
  "group-template": { id: "模板 ID", name: "模板名称", description: "模板说明", leadMemberId: "默认负责人", members: "成员岗位", rules: "默认组规矩", sharedTools: "全组共享工具" },
  secretary: { id: "秘书 ID", name: "秘书名称", avatar: "秘书头像", bio: "一句话人设简介", description: "一句话人设简介", identity: "绑定标准 Hikoo 身份", identityId: "绑定标准 Hikoo 身份", soul: "风格与边界", memory: "初始记忆" },
};
const fallbackFieldLabels: Record<string, string> = { id: "本地 ID", name: "显示名称", description: "说明", specVersion: "规范版本" };

const targetKindName = (kind: string, en = false) => (en ? kind : (targetKindLabels[kind] ?? kind));
const formatFieldLabel = (targetKind: string, path: string, en = false) => {
  const clean = path.replace(/^\//, "");
  return en ? clean : (fieldLabelsByKind[targetKind]?.[clean] ?? fallbackFieldLabels[clean] ?? clean);
};

function targetKindForPackageType(type: string): string {
  switch (type) {
    case "identity_template": return "identity";
    case "group_template": return "group-template";
    case "secretary_template": return "secretary";
    case "provider_preset": return "gateway";
    case "skill": return "skill";
    case "mcp": return "mcp";
    default: return "plugin";
  }
}

function summarizeLocalChanges(changes: readonly MarketChange[], en: boolean): string {
  const created = changes.filter((c) => c.action === "create").length;
  const replaced = changes.filter((c) => c.action === "replace").length;
  const reused = changes.filter((c) => c.action === "reuse").length;
  const parts = en
    ? [created > 0 && `create ${created}`, replaced > 0 && `update ${replaced}`, reused > 0 && `reuse ${reused}`].filter(Boolean)
    : [created > 0 && `新建 ${created} 项`, replaced > 0 && `更新 ${replaced} 项`, reused > 0 && `复用 ${reused} 项`].filter(Boolean);
  return en ? `This action will ${parts.join(", ")} local item(s) (view details)` : `本次将在本机${parts.join("、")}配置（查看写入明细）`;
}

function DlRows({ rows }: { rows: ReadonlyArray<[string, ReactNode] | null | false | "" | undefined> }) {
  return (
    <dl className="market-plugin-release">
      {rows.map((row, idx) => row ? <span key={idx} style={{ display: "contents" }}><dt>{row[0]}</dt><dd>{row[1]}</dd></span> : null)}
    </dl>
  );
}

function PluginReleaseDetails({ release, en }: { release: MarketPluginRelease; en: boolean }) {
  const action = { install: "安装", upgrade: "升级", reinstall: "重新安装", "downgrade-blocked": "已阻止降级" };
  return (
    <DlRows
      rows={[
        [en ? "Plugin" : "原生插件", <><code>{release.pluginId}</code> · {release.version}</>],
        [en ? "Platform" : "目标平台", `${release.target} · ${release.targetCompatible ? (en ? "Compatible" : "兼容") : (en ? "Incompatible" : "不兼容")}`],
        release.action && [en ? "Action" : "本次操作", en ? release.action : action[release.action]],
        release.activeVersion && [en ? "Active version" : "本机活动版本", `${release.activeVersion} ${release.activeTarget ?? ""}`.trim()],
        release.activeSha256 && [en ? "Active archive SHA-256" : "本机活动归档 SHA-256", <code>{release.activeSha256}</code>],
        [en ? "Archive SHA-256" : "归档 SHA-256", <code>{release.archiveSha256}</code>],
        release.publisherFingerprint && [en ? "Publisher fingerprint" : "发布者指纹", <code>{release.publisherFingerprint}</code>],
        [en ? "Signature" : "宿主验签", release.signatureValid ? (en ? "Verified" : "通过") : (en ? "Failed" : "失败")],
      ]}
    />
  );
}

function showValue(value: unknown, en = false): string {
  if (value === undefined) return en ? "Not set" : "未设置";
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

function renderFieldDiffValue(value: unknown, fieldPath: string, displayName: string | undefined, en: boolean) {
  return shouldRenderAvatarPreview(value, fieldPath)
    ? <AvatarValuePreview value={value} name={displayName} en={en} />
    : <pre>{showValue(value, en)}</pre>;
}

function ChangeRow({ change, pkgName, en }: { change: MarketChange; pkgName?: string; en: boolean }) {
  const kindLabel = targetKindName(change.target.kind, en);
  const title = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const avatarLabel = pkgName || change.target.id;
  return (
    <li>
      <span className="market-change-action">{(en ? actionLabelsEn : actionLabels)[change.action]}</span> {kindLabel} <code>{title}</code>
      {change.fields.length > 0 && (
        <details>
          <summary>{en ? `Fields written (${change.fields.length})` : `写入字段（${change.fields.length} 项）`}</summary>
          <table className="market-diff">
            <thead><tr><th>{en ? "Field" : "配置项"}</th><th>{en ? "Value" : "将写入的值"}</th></tr></thead>
            <tbody>
              {change.fields.map((field) => (
                <tr key={field.path}>
                  <th>{formatFieldLabel(change.target.kind, field.path, en)}</th>
                  <td>{renderFieldDiffValue(field.after, field.path, avatarLabel, en)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </li>
  );
}

function OverwriteCard({ change, pkgName, confirmed, onConfirm, onKeepExisting, onSaveAsNewCopy, en }: {
  change: MarketChange; pkgName?: string; confirmed: boolean; onConfirm: () => void;
  onKeepExisting?: () => void; onSaveAsNewCopy?: () => void; en: boolean;
}) {
  const kindLabel = targetKindName(change.target.kind, en);
  const displayName = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const avatarLabel = pkgName || change.target.id;
  return (
    <div className="market-overwrite-card">
      <div className="market-overwrite-head">
        <strong>{en ? `Existing ${kindLabel}: ${displayName}` : `本机已有同名${kindLabel}「${displayName}」`}</strong>
        {change.fields.length > 0 && (
          <span className="market-overwrite-count">
            {en ? `${change.fields.length} field(s) differ` : `有 ${change.fields.length} 项配置不同`}
          </span>
        )}
      </div>
      {change.fields.length > 0 && (
        <table className="market-diff">
          <thead><tr><th>{en ? "Field" : "配置项"}</th><th>{en ? "Current local value" : "本机当前"}</th><th>{en ? "After update" : "更新后"}</th></tr></thead>
          <tbody>
            {change.fields.map((field) => (
              <tr key={field.path}>
                <th>{formatFieldLabel(change.target.kind, field.path, en)}</th>
                <td>{renderFieldDiffValue(field.before, field.path, avatarLabel, en)}</td>
                <td>{renderFieldDiffValue(field.after, field.path, avatarLabel, en)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="market-overwrite-actions">
        {change.confirmationId && (
          <label className="market-check market-overwrite-confirm">
            <input type="checkbox" checked={confirmed} onChange={onConfirm} />
            <span>{en ? `Update local "${displayName}" with the new settings above` : `更新本机「${displayName}」为上述新配置`}</span>
          </label>
        )}
        <div className="market-overwrite-buttons">
          {onKeepExisting && <Button size="small" variant="quiet" onClick={onKeepExisting}>{en ? "Keep existing local config" : "保留本机现有配置（不修改）"}</Button>}
          {onSaveAsNewCopy && change.suggestedLocalId && (
            <Button size="small" variant="primary" onClick={onSaveAsNewCopy}>
              {en ? `Save as new copy (${change.suggestedLocalId})` : `另存为新副本（${change.suggestedLocalId}）`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function ConflictChoiceCard({ item, conflicts, selectedChoices, onSelectChoice, en }: {
  item: MarketUpgradeItem; conflicts: readonly MarketMergeFieldItem[];
  selectedChoices: Readonly<Record<string, MarketMergeChoice>> | undefined;
  onSelectChoice: (fieldId: string, choice: MarketMergeChoice) => void; en: boolean;
}) {
  const targetKind = targetKindForPackageType(item.type);
  const displayName = item.name && item.name !== item.localId ? `${item.name}（${item.localId}）` : item.localId;
  return (
    <div className="market-conflict-card">
      <div className="market-overwrite-head">
        <strong>{displayName}</strong>
        <span className="market-overwrite-count">{en ? `${conflicts.length} conflict(s) to resolve` : `${conflicts.length} 项字段冲突待选择`}</span>
      </div>
      <div className="market-conflict-fields">
        {conflicts.map((field) => {
          const currentChoice = selectedChoices?.[field.id] ?? field.defaultChoice ?? undefined;
          const label = formatFieldLabel(targetKind, field.path, en);
          const groupName = `market-conflict-${item.packageId}-${field.id}`;
          return (
            <div key={field.id} className="market-conflict-field">
              <div className="market-conflict-field-head">
                <span className="market-conflict-field-label">{label}</span>
                <div className="market-conflict-radios" role="radiogroup" aria-label={label}>
                  {(["keep-local", "use-upstream"] as const).map((choice) => (
                    <label key={choice} className={`market-conflict-radio${currentChoice === choice ? " is-selected" : ""}`}>
                      <input type="radio" name={groupName} checked={currentChoice === choice} onChange={() => onSelectChoice(field.id, choice)} />
                      <span>{choice === "keep-local" ? (en ? "Keep local" : "保留本机") : (en ? "Use new version" : "采纳新版")}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="market-conflict-compare">
                <div className="market-conflict-col">
                  <span className="market-conflict-col-title">{en ? "Current local" : "本机当前"}</span>
                  <div className="market-conflict-col-val">{renderFieldDiffValue(field.local, field.path, displayName, en)}</div>
                </div>
                <div className="market-conflict-col">
                  <span className="market-conflict-col-title">{en ? "Market new" : "市场新版"}</span>
                  <div className="market-conflict-col-val">{renderFieldDiffValue(field.upstream, field.path, displayName, en)}</div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function BlueprintToolsRow({ label, tools, resolveName }: {
  label: string;
  tools: ReadonlyArray<{ kind: string; id: string }>;
  resolveName: (tool: { kind: string; id: string }) => string;
}) {
  if (!tools.length) return null;
  return (
    <div className="market-blueprint-tools">
      <span className="market-blueprint-tools-label">{label}</span>
      {tools.map((tool) => <span key={`${tool.kind}:${tool.id}`} className="market-blueprint-tool-tag">{resolveName(tool)}</span>)}
    </div>
  );
}

function TemplateBlueprintOverview({ preview, en }: { preview: MarketPreview; en: boolean }) {
  const [groupViewMode, setGroupViewMode] = useState<"chart" | "list">("chart");
  const target = preview.target;
  const packageByTargetKey = new Map<string, MarketPackage>();
  const packageBySlug = new Map<string, MarketPackage>();
  for (const pkg of preview.packages) {
    for (const t of pkg.targets) packageByTargetKey.set(`${t.kind}:${t.id}`, pkg);
    const slug = pkg.id.includes("/") ? pkg.id.slice(pkg.id.indexOf("/") + 1) : pkg.id;
    packageBySlug.set(`${pkg.type}:${slug}`, pkg);
  }
  const resolveToolName = (tool: { kind: string; id: string }) =>
    (packageByTargetKey.get(`${tool.kind}:${tool.id}`) ?? packageBySlug.get(`${tool.kind}:${tool.id}`))?.name ?? tool.id;

  if (target.groupSource) {
    const group = target.groupSource;
    const leadMember = group.members.find((m) => m.id === group.leadMemberId);
    const patrolMember = group.patrol?.memberId ? group.members.find((m) => m.id === group.patrol?.memberId) : undefined;
    const resolveMemberIdentity = (member: { identity?: string; harness?: string }) => {
      const identPkg = member.identity ? (packageByTargetKey.get(`identity:${member.identity}`) ?? packageBySlug.get(`identity_template:${member.identity}`)) : undefined;
      const effectiveIdentId = identPkg?.targets[0]?.id ?? member.identity;
      const identDisplay = identPkg
        ? `${identPkg.name}（${effectiveIdentId}）`
        : effectiveIdentId || member.harness;
      return identDisplay ? { label: identDisplay, name: identPkg?.name } : undefined;
    };
    const resolveMemberDisplayName = (member: MarketGroupTemplateSource["members"][number]) => {
      if (member.resolvedName?.trim()) return member.resolvedName.trim();
      const raw = member.overrideName?.trim() || member.name;
      const identName = resolveMemberIdentity(member)?.name;
      return resolveIdentityNameTemplate(raw, identName, [member.identity, member.harness, member.id]) || member.id;
    };
    const resolvedMembers = group.members.map((member) => ({
      ...member,
      name: resolveMemberDisplayName(member),
      isDynamicName: hasIdentityNamePlaceholder(member.overrideName?.trim() || member.name),
    }));
    const leadDisplayName = leadMember ? resolveMemberDisplayName(leadMember) : undefined;
    const patrolDisplayName = patrolMember ? resolveMemberDisplayName(patrolMember) : undefined;
    return (
      <section className="market-blueprint" aria-label={en ? "Group template contents" : "项目组模板内容预览"}>
        <div className="market-blueprint-head-row">
          <h3>{en ? "Template contents" : "模板内容预览"}</h3>
          {group.members.length > 0 && (
            <div className="moc-view-switch" role="tablist" aria-label={en ? "Group preview mode" : "架构预览视图"}>
              {(["chart", "list"] as const).map((mode) => (
                <button key={mode} type="button" role="tab" aria-selected={groupViewMode === mode}
                  className={`moc-view-tab${groupViewMode === mode ? " is-active" : ""}`} onClick={() => setGroupViewMode(mode)}>
                  {mode === "chart" ? (en ? "Org Chart" : "架构图") : (en ? "Role List" : "岗位清单")}
                </button>
              ))}
            </div>
          )}
        </div>
        {group.description && <div className="market-blueprint-block"><span className="market-blueprint-label">{en ? "Description" : "模板简介"}</span><p className="market-blueprint-text">{group.description}</p></div>}
        <div className="market-blueprint-meta">
          {leadMember && (
            <span className="market-blueprint-pill">
              {en ? "Lead: " : "默认负责人："}{leadDisplayName}
            </span>
          )}
          <span className="market-blueprint-pill">
            {en ? `${group.members.length} role(s)` : `${group.members.length} 个成员岗位`}
          </span>
          {group.patrol?.enabled && (
            <span className="market-blueprint-pill">
              {en
                ? `Patrol every ${group.patrol.intervalMinutes ?? 10}m`
                : `定时巡检：每 ${group.patrol.intervalMinutes ?? 10} 分钟${patrolMember ? `（${patrolDisplayName}）` : ""}`}
            </span>
          )}
        </div>
        {group.members.length > 0 && groupViewMode === "chart" && (
          <div className="market-blueprint-block">
            <MarketOrgChartView
              group={{
                name: target.name,
                leadMemberId: group.leadMemberId,
                patrol: group.patrol,
                idleWatch: group.idleWatch,
                orgChart: group.orgChart,
                members: resolvedMembers,
              }}
              en={en}
              resolveIdentity={resolveMemberIdentity}
            />
          </div>
        )}
        {group.members.length > 0 && groupViewMode === "list" && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Roles & responsibilities" : "成员岗位"}</span>
            <ul className="market-blueprint-members">
              {resolvedMembers.map((member) => {
                const isLead = member.id === group.leadMemberId;
                const identDisplay = resolveMemberIdentity(member)?.label;
                return (
                  <li key={member.id} className="market-blueprint-member">
                    <div className="market-blueprint-member-head">
                      <strong>{member.name}</strong>
                      {isLead && <span className="market-blueprint-lead">{en ? "Lead" : "负责人"}</span>}
                      {member.isDynamicName && (
                        <span className="market-blueprint-member-ident">
                          {en ? "Dynamic name" : "称谓随身份联动"}
                        </span>
                      )}
                      {identDisplay && (
                        <span className="market-blueprint-member-ident">
                          {en ? "Identity: " : "绑定身份："}{identDisplay}
                        </span>
                      )}
                    </div>
                    {member.role && <p className="market-blueprint-member-role">{member.role}</p>}
                    {member.tools && <BlueprintToolsRow label={en ? "Tools: " : "配备工具："} tools={member.tools} resolveName={resolveToolName} />}
                    {member.instructions && (
                      <details className="market-meta-disclosure">
                        <summary>{en ? "View role instructions" : "查看岗位手册 / 指令"}</summary>
                        <pre className="market-blueprint-pre">{member.instructions}</pre>
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {group.sharedTools && group.sharedTools.length > 0 && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Shared group tools" : "全组共享工具"}</span>
            <BlueprintToolsRow label="" tools={group.sharedTools} resolveName={resolveToolName} />
          </div>
        )}
        {group.rules && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Default group rules" : "默认组规矩"}</span>
            <pre className="market-blueprint-pre">{group.rules}</pre>
          </div>
        )}
      </section>
    );
  }

  if (target.secretarySource) {
    const sec = target.secretarySource;
    const isDynamicName = hasIdentityNamePlaceholder(sec.name);
    const displayName = sec.resolvedName?.trim() || sec.name?.trim();
    const showInstalledName = Boolean(displayName && (isDynamicName || displayName !== target.name));
    const soulSummary = summarizeSecretarySoul(sec.soul, sec.memory);
    return (
      <section className="market-blueprint" aria-label={en ? "Secretary template contents" : "秘书模板内容预览"}>
        <h3>{en ? "Secretary template contents" : "秘书模板内容"}</h3>
        {showInstalledName && (
          <p className="market-field-note">
            {isDynamicName
              ? (en ? `Installed display name: ${displayName} (updates dynamically with the bound identity).` : `安装后显示名称：「${displayName}」（随当前绑定身份自动更新）。`)
              : (en ? `Installed display name: ${displayName}.` : `安装后显示名称：「${displayName}」。`)}
          </p>
        )}
        {sec.description && <p className="market-blueprint-text">{sec.description}</p>}
        {soulSummary && (
          <div className="market-soul-overview" data-soul-overview="">
            <span className="market-blueprint-label">{en ? "Secretary persona & guidelines (SOUL.md)" : "秘书人格与工作准则（SOUL.md）"}</span>
            {soulSummary.title && <strong className="market-soul-title">{soulSummary.title}</strong>}
            {soulSummary.persona && <p className="market-soul-persona">{soulSummary.persona}</p>}
            {soulSummary.guidelines.length > 0 && (
              <ul className="market-soul-guidelines">
                {soulSummary.guidelines.map((line, idx) => <li key={idx}>{line}</li>)}
              </ul>
            )}
          </div>
        )}
        {sec.soul && <details className="market-meta-disclosure"><summary>{en ? "Full SOUL.md (style & boundaries)" : "展开完整 SOUL.md（风格与边界）"}</summary><pre className="market-blueprint-pre">{sec.soul}</pre></details>}
        {sec.memory && <details className="market-meta-disclosure"><summary>{en ? "Full MEMORY.md (initial memory)" : "展开完整 MEMORY.md（初始记忆）"}</summary><pre className="market-blueprint-pre">{sec.memory}</pre></details>}
        <p className="market-field-note">{en ? "New secretaries start disabled; bind or configure the identity afterward in Secretary before enabling." : "新建秘书初始停用，下载落盘后可在「秘书」页完成身份绑定与配置后再启用。"}</p>
      </section>
    );
  }

  if (target.type === "identity_template" && (target.identitySource || target.identity)) {
    const ident = target.identitySource;
    const rec = target.identity;
    const hasMeta = Boolean(rec?.model || rec?.reasoningEffort || rec?.recommendedPermissionMode);
    if (!ident?.description && !ident?.systemPrompt && !ident?.tools?.length && !hasMeta) return null;
    const permLabels: Record<string, string> = { "read-only": en ? "Read-only" : "只读", edits: en ? "Edits" : "允许编辑", "full-access": en ? "Full access" : "完全权限" };
    const permLabel = rec?.recommendedPermissionMode ? permLabels[rec.recommendedPermissionMode] : undefined;
    return (
      <section className="market-blueprint" aria-label={en ? "Identity template contents" : "身份模板内容预览"}>
        <h3>{en ? "Identity contents" : "身份内容预览"}</h3>
        {ident?.description && <p className="market-blueprint-text">{ident.description}</p>}
        {hasMeta && (
          <div className="market-blueprint-meta">
            {rec?.model && <span className="market-blueprint-pill">{en ? "Recommended model: " : "模板推荐模型："}{rec.model}</span>}
            {rec?.reasoningEffort && <span className="market-blueprint-pill">{en ? "Recommended effort: " : "模板推荐思考强度："}{rec.reasoningEffort}</span>}
            {permLabel && <span className="market-blueprint-pill">{en ? "Recommended permission: " : "模板推荐权限："}{permLabel}</span>}
          </div>
        )}
        {ident?.tools && <BlueprintToolsRow label={en ? "Mounted tools: " : "配备工具："} tools={ident.tools} resolveName={resolveToolName} />}
        {ident?.systemPrompt && <details className="market-meta-disclosure"><summary>{en ? "View system prompt" : "查看系统提示词"}</summary><pre className="market-blueprint-pre">{ident.systemPrompt}</pre></details>}
      </section>
    );
  }

  if (target.type === "skill" && target.skillSource) {
    const skill = target.skillSource;
    if (!skill.description && !skill.body && !skill.files?.length) return null;
    return (
      <section className="market-blueprint" aria-label={en ? "Skill contents" : "Skill 内容预览"}>
        <h3>{en ? "Skill contents" : "Skill 内容预览"}</h3>
        {skill.description && <div className="market-blueprint-block"><span className="market-blueprint-label">{en ? "Summary" : "技能说明"}</span><p className="market-blueprint-text">{skill.description}</p></div>}
        {skill.files && skill.files.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Included files: " : "包含文件："}</span>
            {skill.files.map((file) => <span key={file} className="market-blueprint-tool-tag">{file}</span>)}
          </div>
        )}
        {skill.body && <details className="market-meta-disclosure" open><summary>{en ? "SKILL.md instructions" : "SKILL.md 正文说明"}</summary><pre className="market-blueprint-pre">{skill.body}</pre></details>}
      </section>
    );
  }

  if (target.type === "mcp" && target.mcpSource) {
    const mcp = target.mcpSource;
    const transportLabels: Record<string, string> = { stdio: en ? "Local command (stdio)" : "本机命令运行（stdio）", http: en ? "Remote service (HTTP)" : "远程服务（HTTP）", sse: en ? "Remote stream (SSE)" : "远程推送流（SSE）" };
    const secretKeys = [...(mcp.envKeys ?? []), ...(mcp.headerKeys ?? [])];
    return (
      <section className="market-blueprint" aria-label={en ? "MCP configuration preview" : "MCP 工具配置预览"}>
        <h3>{en ? "MCP configuration" : "MCP 工具配置预览"}</h3>
        {mcp.description && <div className="market-blueprint-block"><span className="market-blueprint-label">{en ? "Description" : "工具说明"}</span><p className="market-blueprint-text">{mcp.description}</p></div>}
        <div className="market-blueprint-meta">
          {target.source === "community" && <span className="market-blueprint-pill">{en ? "Community publisher: " : "社区来源："}@{target.ownerGithub || "community"}</span>}
          {mcp.transport && <span className="market-blueprint-pill">{en ? "Transport: " : "连接方式："}{transportLabels[mcp.transport] ?? mcp.transport}</span>}
          {mcp.command && <span className="market-blueprint-pill">{en ? "Command: " : "启动命令："}{[mcp.command, ...(mcp.args ?? [])].join(" ")}</span>}
          {mcp.url && <span className="market-blueprint-pill">{en ? "Endpoint: " : "服务地址："}{mcp.url}</span>}
        </div>
        {secretKeys.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Required credentials / env: " : "安装后需配置项："}</span>
            {secretKeys.map((key) => <span key={key} className="market-blueprint-tool-tag">{key}</span>)}
          </div>
        )}
      </section>
    );
  }

  if (target.type === "provider_preset" && target.providerSource) {
    const prov = target.providerSource;
    const protoLabels: Record<string, string> = { "openai-chat": "OpenAI 通用接口 (openai-chat)", "openai-responses": "OpenAI Responses (openai-responses)", "anthropic-messages": "Anthropic 接口 (anthropic-messages)" };
    const authLabelsMap: Record<string, string> = { "api-key": en ? "API Key" : "API 密钥", subscription: en ? "Subscription login" : "账号订阅登录", none: en ? "No auth" : "无需认证" };
    const capPills = [
      prov.capabilities?.listModels && (en ? "Model discovery" : "支持自动拉取模型列表"),
      prov.capabilities?.queryQuota && (en ? "Quota check" : "支持查询额度"),
      prov.capabilities?.classifyError && (en ? "Error classification" : "支持错误归类"),
    ].filter(Boolean) as string[];
    return (
      <section className="market-blueprint" aria-label={en ? "Provider preset overview" : "供应商预设概览"}>
        <h3>{en ? "Provider overview" : "供应商预设概览"}</h3>
        {prov.description && <p className="market-blueprint-text">{prov.description}</p>}
        <div className="market-blueprint-meta">
          {prov.defaultAuthMode && <span className="market-blueprint-pill">{en ? "Auth: " : "默认认证："}{authLabelsMap[prov.defaultAuthMode] ?? prov.defaultAuthMode}</span>}
          {prov.defaultUpstreamUrl && <span className="market-blueprint-pill">{en ? "Default endpoint: " : "默认接口地址："}{prov.defaultUpstreamUrl}</span>}
          {prov.defaultModel && <span className="market-blueprint-pill">{en ? "Default model: " : "默认模型："}{prov.defaultModel}</span>}
        </div>
        {prov.supportedProtocols && prov.supportedProtocols.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Supported protocols: " : "支持协议："}</span>
            {prov.supportedProtocols.map((p) => <span key={p} className="market-blueprint-tool-tag">{en ? p : (protoLabels[p] ?? p)}</span>)}
          </div>
        )}
        {capPills.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Capabilities: " : "支持能力："}</span>
            {capPills.map((cap) => <span key={cap} className="market-blueprint-tool-tag">{cap}</span>)}
          </div>
        )}
      </section>
    );
  }
  return null;
}

const templateTargetKind: Record<string, string> = { group_template: "group-template", secretary_template: "secretary", provider_preset: "gateway" };

function collectInstalledCopies(
  pkg?: MarketPackage,
  changes?: readonly MarketChange[],
  keptIds?: readonly string[],
): Array<{ target: MarketTarget; version: string; uninstallable: boolean }> {
  if (!pkg) return [];
  const out: Array<{ target: MarketTarget; version: string; uninstallable: boolean }> = [];
  const seen = new Set<string>();
  const push = (kind: string, id: string, version: string, uninstallable = true) => {
    const key = `${kind}:${id}`;
    if (!id || seen.has(key)) return;
    seen.add(key);
    out.push({ target: { kind, id }, version, uninstallable });
  };
  for (const row of pkg.identityInstances ?? []) push("identity", row.localId, row.base.version, true);
  for (const row of pkg.skillInstances ?? []) push("skill", row.localId, row.base.version, true);
  for (const row of pkg.mcpInstances ?? []) push("mcp", row.localId, row.base.version, true);
  for (const row of pkg.templateInstances ?? []) {
    const kind = templateTargetKind[row.resourceType];
    if (kind) push(kind, row.localId, row.base.version, true);
  }
  if (pkg.type === "provider_preset" && changes?.length && !keptIds?.includes(pkg.id)) {
    for (const c of changes) if (c.packageId === pkg.id && c.target.kind === "gateway" && c.action === "reuse") push("gateway", c.target.id, pkg.version, false);
  }
  if (pkg.pluginRelease?.activeVersion && pkg.pluginRelease.pluginId) {
    push("plugin", pkg.pluginRelease.pluginId, pkg.pluginRelease.activeVersion, pkg.pluginRelease.pluginId !== "hikoo.market");
  }
  return out;
}

function prunePackageChoices(
  choices: MarketOptions["choices"],
  packageIds: readonly string[],
): MarketOptions["choices"] {
  if (!choices || packageIds.length === 0) return choices;
  let mutated = false;
  const next = { ...choices };
  for (const pkgId of packageIds) {
    if (pkgId in next) {
      delete next[pkgId];
      mutated = true;
    }
  }
  if (!mutated) return choices;
  return Object.keys(next).length > 0 ? next : undefined;
}

function formatMarketIssueMessage(issue: { code: string; message: string }, en: boolean): string {
  switch (issue.code) {
    case "COMMUNITY_TRUST_REQUIRED":
      return en
        ? "Confirm publisher trust above before installing this community plugin."
        : "请先在上方点击「复核发布者信任」确认该社区发布者身份，再继续下载安装。";
    case "COMMUNITY_SANDBOX_UNSUPPORTED":
      return en
        ? "This host does not support sandbox isolation required by this community plugin."
        : "当前运行环境不支持该社区插件所需的隔离沙箱，无法安装。";
    case "MARKET_COPY_REQUIRED":
      return en
        ? "Multiple local copies exist. Enter a new local ID or choose an existing copy above."
        : "本机已有多个同源副本，请在上方输入新的本机 ID 或选择要操作的副本。";
    case "LOCAL_ID_BROWSER_PROFILE_EXISTS":
      return en
        ? "That local ID already has an isolated browser profile from another identity. Choose a new local ID."
        : "该本机 ID 已有其他身份遗留的独立浏览器资料，请改用新的本机 ID。";
    case "BUNDLED_AVAILABLE":
      return en
        ? "This bundled plugin is not installed yet. Open Plugins & Market → Discover to install it."
        : "该随壳内置插件尚未安装，请前往「插件与市场 → 发现」一键安装。";
    default:
      return issue.message;
  }
}

function formatReviewLabel(kind: string | undefined, en: boolean): string {
  if (kind === "tools") return en ? "Executable tool / plugin" : "可执行工具 / 插件";
  if (kind === "auth") return en ? "Credentials & auth" : "凭据与认证";
  return en ? "Security confirmation" : "安全确认";
}

function formatPublisherTrustStatus(status: string | undefined, en: boolean): string | undefined {
  if (status === "trusted") return en ? "Trusted" : "已信任";
  if (status === "key-rotated") return en ? "Key rotated" : "已换钥";
  if (status === "untrusted" || status === "pending") return en ? "Pending trust" : "待确认信任";
  return undefined;
}

export interface MarketPackageControls<P extends MarketPackage> {
  pkg: P; options: MarketOptions; current: boolean; edit: (options: MarketOptions) => void;
}
export interface MarketInstalledCopy { target: MarketTarget; version: string; }

interface Props<P extends MarketPackage> {
  pin: MarketPin; versions: readonly MarketRelease[]; expectedDigest?: string;
  installer: MarketInstaller<P> | null; onSelect: (pin: MarketPin) => void; active: boolean;
  onCancel: () => void; onInstalled: (result: Extract<MarketInstallResult<P>, { ok: true }>) => void | Promise<void>;
  onBusy: (busy: boolean) => void; onDirtyChange?: (dirty: boolean) => void;
  renderTargetOverview?: (pkg: P) => ReactNode;
  renderInstalledActions?: (copy: MarketInstalledCopy, ctx: MarketPackageControls<P> & { totalCopies: number }) => ReactNode;
  renderInstalledFooter?: (ctx: MarketPackageControls<P>) => ReactNode;
  renderPackageControls?: (props: MarketPackageControls<P>) => ReactNode;
  renderResultActions?: (pkg: P) => ReactNode;
  onViewLocal?: (target: MarketTarget, pkg?: P) => void;
  onUninstallLocal?: (target: MarketTarget, options?: { removeBrowsers?: boolean }) => Promise<void>;
  onManageInstalled?: (itemId?: string) => void;
  formatError?: (error: unknown) => string; refreshKey?: number;
}

export function MarketInstallPanel<P extends MarketPackage>({
  pin, versions, expectedDigest, installer, onSelect, active, onCancel, onInstalled, onBusy, onDirtyChange,
  renderTargetOverview, renderInstalledActions, renderInstalledFooter, renderPackageControls, renderResultActions,
  onViewLocal, onUninstallLocal, onManageInstalled, formatError = formatVortexError, refreshKey = 0,
}: Props<P>) {
  const en = useUiLocale().startsWith("en");
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [options, setOptions] = useState<MarketOptions>({});
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ request: MarketPreviewRequest; attempt: number; refreshKey: number; preview: MarketPreview<P> }>();
  const [error, setError] = useState("");
  const [actionFailed, setActionFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [installed, setInstalled] = useState<Extract<MarketInstallResult<P>, { ok: true }>>();
  const [readbackError, setReadbackError] = useState("");
  const [readingBack, setReadingBack] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState<MarketTarget | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);
  const [reinstallExpanded, setReinstallExpanded] = useState(false);
  const [securityConfirmOpen, setSecurityConfirmOpen] = useState(false);
  const savingRef = useRef(false);
  const wasActiveRef = useRef(active);
  const request = useMemo<MarketPreviewRequest>(() => Object.keys(options).length ? { ...pin, options } : { ...pin }, [pin, options, active, installer, expectedDigest]);
  const preview = reply && sameMarketPin(reply.request, pin) ? reply.preview : undefined;
  const current = reply?.request === request && reply.attempt === attempt && reply.refreshKey === refreshKey;
  const stalePreviewOnError = Boolean(error && preview && !current);
  const pinnedRelease = versions.find((release) => sameMarketPin(marketPin(release), pin));
  const readOnly = blocksMarketAdoption(pinnedRelease?.revocation?.severity) || blocksMarketAdoption(preview?.target.communityPluginRelease?.revocationStatus);
  const choices = versions.filter((release) => release.id === pin.id && !blocksMarketAdoption(release.revocation?.severity) && !(release === pinnedRelease && readOnly));
  const selectedIndex = choices.findIndex((release) => release === pinnedRelease);

  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!wasActive && active && installed && !readingBack) {
      setInstalled(undefined);
      setReadbackError("");
      setReinstallExpanded(false);
      setSecurityConfirmOpen(false);
      setAttempt((value) => value + 1);
    }
  }, [active, installed, readingBack]);

  useEffect(() => {
    if (!active || !installer || installed) return;
    let live = true;
    setError("");
    setActionFailed(false);
    // Cancelling the timer also coalesces hash/focus delivery and StrictMode's mount probe.
    const timeout = window.setTimeout(() => {
      void installer.preview(request).then((next) => {
        if (!live) return;
        if (!sameMarketPin(next.pin, pin) || !sameMarketPin(next.target, pin) || !next.previewId ||
          (expectedDigest !== undefined && next.target.content_sha256 !== expectedDigest)) {
          throw Error(en ? "Preview does not match the selected release." : "预览返回的资源 ID、版本或提交与所选快照不符。");
        }
        setReply({ request, attempt, refreshKey, preview: next });
      }).catch((failure) => { if (live) setError(formatError(failure)); });
    }, request.options ? 160 : 0);
    return () => { live = false; window.clearTimeout(timeout); };
  }, [active, installer, installed, pin, request, attempt, refreshKey, en, formatError, expectedDigest]);

  const clearErrors = () => { setError(""); setActionFailed(false); };
  const retry = () => { clearErrors(); setAttempt((value) => value + 1); };

  function edit(next: MarketOptions) {
    clearErrors();
    setOptions((previous) => {
      const changedLocalIdPkgs = new Set<string>();
      for (const id of new Set([...Object.keys(previous.localIds ?? {}), ...Object.keys(next.localIds ?? {})])) {
        if ((previous.localIds?.[id] ?? "") !== (next.localIds?.[id] ?? "")) changedLocalIdPkgs.add(id);
      }
      let keepExisting = next.keepExisting;
      if (keepExisting?.length && changedLocalIdPkgs.size > 0) {
        const filtered = keepExisting.filter((id) => !changedLocalIdPkgs.has(id));
        keepExisting = filtered.length > 0 ? filtered : undefined;
      }
      const choices = prunePackageChoices(next.choices, [...changedLocalIdPkgs]);
      return { ...next, keepExisting, choices, confirmations: [] };
    });
  }

  function confirmOverwrite(id: string) {
    setOptions((previous) => {
      const checks = new Set(previous.confirmations);
      if (checks.has(id)) checks.delete(id);
      else checks.add(id);
      return { ...previous, confirmations: [...checks] };
    });
  }

  function setConflictChoice(packageId: string, fieldId: string, choice: MarketMergeChoice) {
    clearErrors();
    setOptions((previous) => ({
      ...previous,
      choices: { ...previous.choices, [packageId]: { ...previous.choices?.[packageId], [fieldId]: choice } },
      confirmations: [],
    }));
  }

  function keepExistingPkg(packageId: string) {
    clearErrors();
    setOptions((previous) => {
      const kept = new Set(previous.keepExisting ?? []);
      kept.add(packageId);
      return {
        ...previous,
        keepExisting: [...kept],
        choices: prunePackageChoices(previous.choices, [packageId]),
        confirmations: [],
      };
    });
  }

  function unkeepExistingPkg(packageId: string) {
    clearErrors();
    setOptions((previous) => {
      const kept = (previous.keepExisting ?? []).filter((id) => id !== packageId);
      return {
        ...previous,
        keepExisting: kept.length > 0 ? kept : undefined,
        choices: prunePackageChoices(previous.choices, [packageId]),
        confirmations: [],
      };
    });
  }

  function saveAsNewCopy(packageId: string, nextLocalId: string) {
    clearErrors();
    setOptions((previous) => {
      const kept = (previous.keepExisting ?? []).filter((id) => id !== packageId);
      return {
        ...previous,
        keepExisting: kept.length > 0 ? kept : undefined,
        localIds: { ...previous.localIds, [packageId]: nextLocalId },
        choices: prunePackageChoices(previous.choices, [packageId]),
        confirmations: [],
      };
    });
  }

  async function readBack(result: Extract<MarketInstallResult<P>, { ok: true }>) {
    setReadbackError("");
    setReadingBack(true);
    try { await onInstalled(result); }
    catch (failure) { setReadbackError(formatError(failure)); }
    finally { setReadingBack(false); }
  }

  const targetAvatar = useMemo(() => {
    const explicit = preview?.target.identitySource?.avatar ?? preview?.target.secretarySource?.avatar;
    if (explicit && resolveAvatarSrc(explicit)) return explicit;
    if (!preview) return undefined;
    for (const change of preview.changes) {
      if (change.packageId !== preview.target.id) continue;
      const avatarField = change.fields.find((field) => isAvatarFieldPath(field.path));
      if (typeof avatarField?.after === "string" && resolveAvatarSrc(avatarField.after)) return avatarField.after;
    }
    if (preview.target.type === "secretary_template") {
      for (const dep of preview.packages) {
        if (dep.id !== preview.target.id && dep.type === "identity_template" && dep.identitySource?.avatar && resolveAvatarSrc(dep.identitySource.avatar)) {
          return dep.identitySource.avatar;
        }
      }
    }
    return undefined;
  }, [preview]);

  const installedCopies = useMemo(() => collectInstalledCopies(preview?.target, preview?.changes, options.keepExisting), [preview?.target, preview?.changes, options.keepExisting]);
  const conflictEntries = useMemo(() => (preview?.upgrades ?? [])
    .map((item) => ({ item, conflicts: item.fields.filter((f) => f.kind === "conflict") }))
    .filter((entry) => entry.conflicts.length > 0), [preview?.upgrades]);
  const hasPendingUpgrade = Boolean(
    preview?.upgrades?.some((u) => u.status === "fast-forward" || u.status === "three-way" || u.status === "conflicts"),
  );
  const hasWriteChanges = Boolean(preview?.changes.some((c) => c.action !== "reuse"));
  const unconfirmedReviews = useMemo(() => (preview?.reviews ?? []).filter((r) => !r.confirmed), [preview?.reviews]);
  const unconfirmedOverwrites = useMemo(() => (preview?.changes ?? []).filter((c) => c.collision === true || (c.action === "replace" && !c.confirmed)), [preview?.changes]);
  const unresolvedConflict = useMemo(
    () => conflictEntries.some(({ item, conflicts }) => conflicts.some((f) => !(options.choices?.[item.packageId]?.[f.id] ?? f.defaultChoice))),
    [conflictEntries, options.choices],
  );
  const userModifiedOptions = useMemo(() => Object.values(options).some((v) =>
    Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : v !== undefined && v !== "",
  ), [options]);
  const panelDirty = userModifiedOptions || Boolean(installed);
  useEffect(() => { onDirtyChange?.(panelDirty); }, [onDirtyChange, panelDirty]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  const hasCopyRequiredIssue = Boolean(preview?.issues.some((issue) => issue.code === "MARKET_COPY_REQUIRED"));
  const suppressMultiCopyBlock = Boolean(hasCopyRequiredIssue && installedCopies.length > 0 && !userModifiedOptions && !reinstallExpanded);
  const blockingIssues = useMemo(
    () => (preview?.issues ?? []).filter((issue) => !(suppressMultiCopyBlock && issue.code === "MARKET_COPY_REQUIRED")),
    [preview?.issues, suppressMultiCopyBlock],
  );
  const alreadyInstalledUpToDate = Boolean(
    preview && installedCopies.length > 0 && !hasPendingUpgrade && !hasWriteChanges &&
    (unconfirmedReviews.length === 0 || suppressMultiCopyBlock) &&
    blockingIssues.length === 0 && !userModifiedOptions,
  );
  const showSetupForm = !alreadyInstalledUpToDate || reinstallExpanded;

  const pushActionError = (message: string) => {
    setActionFailed(true);
    toast.push({ id: "market-install-action-error", tone: "error", text: message });
  };

  async function runUninstall(target: MarketTarget) {
    if (!onUninstallLocal || savingRef.current) return;
    const key = `${target.kind}:${target.id}`;
    const removedBrowser = target.kind === "identity" && removeBrowsers;
    savingRef.current = true; setUninstallingKey(key); setActionFailed(false); onBusy(true);
    try {
      await onUninstallLocal(target, target.kind === "identity" ? { removeBrowsers } : undefined);
      setConfirmUninstall(null); setRemoveBrowsers(false); setReinstallExpanded(false);
      const text = target.kind === "plugin"
        ? (en ? `Uninstalled “${target.id}”. User data and settings in ~/.hikoo were preserved.` : `已卸载「${target.id}」，你在 ~/.hikoo 中的用户数据与配置已保留。`)
        : removedBrowser
          ? (en ? `Uninstalled “${target.id}” and deleted its isolated browser profile. Other user data in ~/.hikoo was preserved.` : `已卸载「${target.id}」并删除其独立浏览器资料，~/.hikoo 中其余用户数据已保留。`)
          : (en ? `Uninstalled “${target.id}” and its own configuration. Other user data in ~/.hikoo was preserved.` : `已卸载「${target.id}」及其专属配置，~/.hikoo 中其余用户数据与本地文件已保留。`);
      toast.push({ id: "market-uninstall-ok", tone: "ok", text });
      setOptions({}); setAttempt((value) => value + 1);
    } catch (failure) { pushActionError(formatError(failure)); }
    finally { savingRef.current = false; setUninstallingKey(null); onBusy(false); }
  }

  const invalidRelease = preview?.packages.some((p) => (p.type === "channel" || p.type === "harness_adapter")
    && (!p.pluginRelease?.signatureValid || !p.pluginRelease.targetCompatible || p.pluginRelease.action === "downgrade-blocked"));
  const needsSecurityModal = Boolean(preview && unconfirmedReviews.length > 0 && preview.issues.length === 0 && unconfirmedOverwrites.length === 0 && !unresolvedConflict);
  const canSubmit = Boolean(active && current && preview && (preview.ready || needsSecurityModal) && !readOnly && !invalidRelease && !error && !actionFailed && !installed && !saving);

  async function trustPublisher(pkg: P) {
    if (!bridge || !active || !current || readOnly || savingRef.current || !pkg.communityPluginRelease?.trustIntent) return;
    savingRef.current = true; setSaving(true); setActionFailed(false); onBusy(true);
    try {
      if (await bridge.invoke<boolean>("market.community.trust", { id: pkg.id, version: pkg.version, commit: pkg.commit })) {
        setOptions((previous) => ({ ...previous, confirmations: [] }));
        setAttempt((previous) => previous + 1);
      }
    } catch (failure) { pushActionError(formatError(failure)); }
    finally { savingRef.current = false; setSaving(false); onBusy(false); }
  }

  async function executeInstall(confirmReviewIds?: readonly string[]) {
    if (!installer || !preview || savingRef.current) return;
    savingRef.current = true; setSaving(true); onBusy(true);
    try {
      let installRequest: MarketPreviewRequest = request;
      let effectivePreview: MarketPreview<P> = preview;
      if (confirmReviewIds?.length) {
        const nextOptions: MarketOptions = { ...options, confirmations: [...new Set([...(options.confirmations ?? []), ...confirmReviewIds])] };
        installRequest = { ...pin, options: nextOptions };
        const confirmedPreview = await installer.preview(installRequest);
        if (!sameMarketPin(confirmedPreview.pin, pin) || !sameMarketPin(confirmedPreview.target, pin) || !confirmedPreview.previewId ||
          (expectedDigest !== undefined && confirmedPreview.target.content_sha256 !== expectedDigest)) {
          throw Error(en ? "Preview does not match the selected release." : "预览返回的资源 ID、版本或提交与所选快照不符。");
        }
        setReply({ request: installRequest, attempt, refreshKey, preview: confirmedPreview });
        if (!confirmedPreview.ready) {
          setOptions(nextOptions); setSecurityConfirmOpen(false);
          pushActionError(confirmedPreview.issues[0]?.message ?? (en ? "Additional confirmation is required." : "本机状态已变化，请先处理待确认项。"));
          return;
        }
        effectivePreview = confirmedPreview;
      }
      const result = await installer.install({ ...installRequest, previewId: effectivePreview.previewId });
      if (result.ok) {
        if (!sameMarketPin(result.target, pin) || result.target.content_sha256 !== effectivePreview.target.content_sha256) {
          throw Error(en ? "Install receipt does not match the selected release." : "采用回执与所选发行不符。");
        }
        setSecurityConfirmOpen(false); setInstalled(result); setOptions({});
        await readBack(result);
      } else {
        setSecurityConfirmOpen(false);
        pushActionError(formatError({ code: result.error.code, message: result.error.message, details: { code: result.error.code, ...(result.error.packageId ? { packageId: result.error.packageId } : {}) } }));
      }
    } catch (failure) { setSecurityConfirmOpen(false); pushActionError(formatError(failure)); }
    finally { savingRef.current = false; setSaving(false); onBusy(false); }
  }

  function handlePrimaryInstallClick() {
    if (!canSubmit || !preview) return;
    if (needsSecurityModal) { setSecurityConfirmOpen(true); return; }
    void executeInstall();
  }

  if (installed) {
    const needsLocalConfigHint = installed.packages.some((p) =>
      p.type === "identity_template" || p.type === "group_template" || p.type === "secretary_template" || p.type === "provider_preset",
    );
    return (
      <section className="market-inspector" aria-label={en ? "Install result" : "安装结果"}>
        <h2>{en ? "Installed " : "已下载并安装 "}{installed.target.name}</h2>
        <p>{en ? `Installed ${installed.packages.length} item(s).` : `已落盘 ${installed.packages.length} 项资源。`}</p>
        {needsLocalConfigHint && (
          <p className="market-field-note">
            {en ? "Downloaded with template recommendations preserved. Finish binding engines, models, or API keys in the corresponding local page." : "已原样下载落盘并保留模板推荐信息，可前往对应本机原生页完成引擎、模型或密钥配置。"}
          </p>
        )}
        <ul className="market-installed-result-list">
          {installed.packages.map((p) => (
            <li key={p.id}>
              <span>{p.name} <code>{p.targets.map((t) => t.id).join("、")}</code></span>
              <span className="market-result-actions">{!readingBack && !readbackError && renderResultActions?.(p)}</span>
            </li>
          ))}
        </ul>
        {readingBack && <p role="status">{en ? "Reading local resources…" : "正在读取本机资源…"}</p>}
        {readbackError && (
          <div className="market-issue" role="alert">
            {en ? "Could not read back the local resource. " : "本机资源读回失败。"}{readbackError}
            <Button size="small" onClick={() => void readBack(installed)}>{en ? "Retry readback" : "重试读回"}</Button>
          </div>
        )}
        <div className="market-actions">
          {onManageInstalled && (
            <Button size="small" variant="quiet" data-action="market-goto-installed" disabled={saving}
              onClick={() => onManageInstalled(installed.target.targets[0]?.id ?? installed.target.pluginRelease?.pluginId)}>
              {en ? "Plugins & Market → Installed ↗" : "前往插件与市场 → 已安装"}
            </Button>
          )}
          <Button disabled={saving} onClick={onCancel}>{en ? "Back to market" : "返回市场"}</Button>
        </div>
      </section>
    );
  }

  const securityPackages = preview
    ? [...new Set(unconfirmedReviews.map((r) => r.packageId))].map((id) => preview.packages.find((p) => p.id === id)).filter((p): p is P => Boolean(p))
    : [];
  const primaryButtonLabel = alreadyInstalledUpToDate && !hasWriteChanges
    ? (en ? "No changes to apply" : "当前配置无改动")
    : hasPendingUpgrade
      ? (en ? `Update to v${pin.version}` : `更新到 v${pin.version}`)
      : installedCopies.length > 0 && hasWriteChanges
        ? (en ? "Apply changes" : "应用配置并安装")
        : (en ? "Download & install" : "下载并安装");

  const isLocalPlugin = pin.commit === "local";
  return (
    <section className="market-inspector" aria-label={alreadyInstalledUpToDate ? (en ? "Installed resource details" : "已安装资源详情") : (en ? "Resource preview" : "资源详情预览")}>
      <header>
        <div className="market-inspector-head-row">
          <h2>{alreadyInstalledUpToDate ? (en ? "Installed" : "已安装") : (en ? "Resource details" : "资源详情")}</h2>
          <Button size="small" variant="quiet" className="market-inspector-back" data-action="market-detail-back" disabled={saving} onClick={onCancel}>
            {en ? "← Back to list" : "← 返回列表"}
          </Button>
        </div>
        {targetAvatar ? (
          <div className="market-inspector-title-row">
            <AvatarBadge src={targetAvatar} name={preview?.target.name || pin.id} size="xl" label={preview?.target.name || pin.id} />
            <div className="market-inspector-title-meta">
              <h3>{preview?.target.name || pin.id}</h3>
              <p className="market-pin">v{pin.version}{alreadyInstalledUpToDate ? (en ? " · Up to date on this machine" : " · 本机已是当前版本") : ""}</p>
            </div>
          </div>
        ) : (
          <>
            <h3>{preview?.target.name || pin.id}</h3>
            <p className="market-pin">v{pin.version}{alreadyInstalledUpToDate ? (en ? " · Up to date on this machine" : " · 本机已是当前版本") : ""}</p>
          </>
        )}
        {isLocalPlugin && preview?.target.publishedPurpose && <p className="market-field-note">{preview.target.publishedPurpose}</p>}
        <details className="market-meta-disclosure">
          <summary>{en ? "Version & verification details" : "版本与校验详情"}</summary>
          <p className="market-pin">ID <code>{pin.id}</code><br />Commit <code>{pin.commit}</code>{preview ? <><br />{en ? "Catalog revision " : "目录修订 "}{preview.catalog_revision}</> : null}</p>
        </details>
        {readOnly && <p className="market-field-note">{en ? "Read-only preview" : "只读预览"}</p>}
        {pinnedRelease?.revocation && !preview?.target.communityPluginRelease && (
          <p className="market-issue" role="status"><MarketReleaseNotice {...pinnedRelease.revocation} en={en} /></p>
        )}
        {choices.length > 0 && (versions.length > 1 || selectedIndex < 0) && (
          <div className="sp-field">
            <span className="sp-field-label">{en ? "Select version" : "选择版本"}</span>
            <PaperSelect label={en ? "Select version" : "选择版本"} hideLabel block allowEmpty={false} disabled={saving}
              values={selectedIndex >= 0 ? [String(selectedIndex)] : []}
              placeholder={selectedIndex < 0 ? `${en ? "Linked version" : "链接指定的快照"} · ${pin.version}` : undefined}
              options={choices.map((r, index) => ({ value: String(index), label: `${r.version} · ${r.commit_sha.slice(0, 10)}` }))}
              onChange={(next) => { const r = next[0] ? choices[Number(next[0])] : undefined; if (r) onSelect(marketPin(r)); }} />
          </div>
        )}
      </header>

      {error && (
        <div role="alert" className="market-issue">
          {error}
          {stalePreviewOnError && (
            <p className="market-field-note">{en ? "Preview below reflects your previous valid settings; adjust options or click Refresh preview." : "下方预览仍为修改参数前的旧结果；修正选项或点击「重新预览」后将刷新。"}</p>
          )}
        </div>
      )}
      {!current && !error && <p role="status">{en ? "Loading resource details…" : "正在读取资源详情…"}</p>}

      {preview && installedCopies.length > 0 && (
        <section className="market-installed-box" aria-label={en ? "Installed on this machine" : "已安装在本机"}>
          <div className="market-installed-head">
            <h3>{en ? "Installed locally" : "已安装在本机"}</h3>
            {onManageInstalled && (
              <Button size="small" variant="quiet" data-action="market-goto-installed" disabled={saving}
                onClick={() => onManageInstalled(installedCopies[0]?.target.id)}>
                {en ? "Plugins & Market → Installed ↗" : "前往插件与市场 → 已安装"}
              </Button>
            )}
          </div>
          <ul className="market-installed-list">
            {installedCopies.map((copy) => {
              const { target, version } = copy;
              const key = `${target.kind}:${target.id}`;
              const confirming = confirmUninstall?.kind === target.kind && confirmUninstall.id === target.id;
              const busyHere = uninstallingKey === key;
              return (
                <li key={key} className="market-installed-row">
                  <span className="market-installed-meta"><code>{target.id}</code> <small>v{version}</small></span>
                  <span className="market-installed-actions">
                    {onViewLocal && <Button size="small" variant="quiet" disabled={saving || Boolean(uninstallingKey)} onClick={() => onViewLocal(target, preview.target)}>{en ? "View local" : "去本地查看"}</Button>}
                    {renderInstalledActions?.(copy, { pkg: preview.target, options, current, edit, totalCopies: installedCopies.length })}
                    {onUninstallLocal && copy.uninstallable && !confirming && (
                      <Button size="small" variant="quiet" disabled={saving || Boolean(uninstallingKey)}
                        onClick={() => { clearErrors(); setRemoveBrowsers(false); setConfirmUninstall(target); }}>
                        {en ? "Uninstall" : "卸载"}
                      </Button>
                    )}
                  </span>
                  {confirming && (
                    <div className="market-uninstall-confirm" role="alert">
                      <span>{target.kind === "plugin"
                        ? (en ? `Uninstall “${target.id}”? This removes the plugin while keeping your user data and settings in ~/.hikoo.` : `确定卸载「${target.id}」？将移除该插件，你在 ~/.hikoo 中的用户数据与配置会完整保留。`)
                        : (en ? `Uninstall “${target.id}”? This removes the local item definition and its own configuration; other user data and files in ~/.hikoo remain intact.` : `确定卸载「${target.id}」？将移除该本机条目定义及其专属配置，~/.hikoo 中其余用户数据与本地文件保留。`)}</span>
                      {target.kind === "identity" && (
                        <label className="market-check">
                          <input type="checkbox" checked={removeBrowsers} disabled={busyHere || saving} onChange={(e) => setRemoveBrowsers(e.target.checked)} />
                          <span>{en ? "Also delete isolated browser profile (keeps web logins by default for reinstall)" : "同时删除独立浏览器资料（含网站登录态，默认保留以便重装复用）"}</span>
                        </label>
                      )}
                      <span className="market-installed-actions">
                        <Button size="small" variant="danger" busy={busyHere} disabled={saving} onClick={() => void runUninstall(target)}>{en ? "Confirm uninstall" : "确认卸载"}</Button>
                        <Button size="small" variant="quiet" disabled={busyHere} onClick={() => { setRemoveBrowsers(false); setConfirmUninstall(null); }}>{en ? "Cancel" : "取消"}</Button>
                      </span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {renderInstalledFooter?.({ pkg: preview.target, options, current, edit })}
        </section>
      )}

      {preview && <TemplateBlueprintOverview preview={preview} en={en} />}
      {preview && renderTargetOverview?.(preview.target)}

      {preview && showSetupForm && (() => {
        const pkgNameById = new Map(preview.packages.map((p) => [p.id, p.name]));
        const hasPluginRelease = preview.packages.some((p) => Boolean(p.pluginRelease || p.communityPluginRelease));
        const hasPackageAlert = preview.packages.some((p) => Boolean(p.browserProfile || p.requiresAuthorization))
          || preview.issues.some((issue) => Boolean(issue.packageId) && issue.code !== "MARKET_CHOICE_REQUIRED");
        const keptIds = options.keepExisting ?? [];
        const normalChanges = preview.changes.filter((c) => !c.collision && !(c.action === "replace" && !c.confirmed));
        const visibleIssues = blockingIssues.filter((issue) => !(issue.code === "MARKET_CHOICE_REQUIRED" && conflictEntries.length > 0));
        const packageList = (
          <ol className="market-packages">
            {preview.packages.map((p) => (
              <li key={p.id}>
                <details open={Boolean(p.browserProfile || p.pluginRelease || p.communityPluginRelease || preview.packages.length === 1) || undefined}>
                  <summary>
                    {p.name}{" "}
                    <span>
                      {marketTypeName(p.type, en)} · v{p.version}
                      {p.browserProfile
                        ? (p.browserProfile.status === "auto-isolated" ? (en ? " · isolated ID" : " · 已自动隔离 ID")
                          : p.browserProfile.status === "collision-confirm-required" ? (en ? " · browser profile check" : " · 需确认浏览器资料")
                            : (en ? " · reusing browser profile" : " · 复用已有浏览器资料"))
                        : ""}
                    </span>
                  </summary>
                  <MarketPackageFields pkg={p} options={options} onChange={edit} />
                  {p.pluginRelease && <PluginReleaseDetails release={p.pluginRelease} en={en} />}
                  {p.communityPluginRelease && (
                    <CommunityReleaseDetails release={p.communityPluginRelease} en={en}
                      review={current && !readOnly && p.communityPluginRelease.trustIntent && bridge ? () => void trustPublisher(p) : undefined} />
                  )}
                  {renderPackageControls?.({ pkg: p, options, current, edit })}
                  {p.requiresAuthorization && (
                    <p className="market-field-note">{en ? "After installation, enter the full Authorization header value in the local credentials panel." : "安装后在本机凭据面板填写 Authorization 的完整值，例如 Bearer <your-token>。运行时原样发送。"}</p>
                  )}
                  <details className="market-meta-disclosure">
                    <summary>
                      {en ? "Source & checksum details" : "版本校验与依赖明细"}
                      {p.dependency_lock.length > 0 ? (en ? ` (${p.dependency_lock.length} pinned dependencies)` : `（含 ${p.dependency_lock.length} 项锁定依赖）`) : ""}
                    </summary>
                    <p className="market-pin"><code>{p.id}</code><br />Git <code>{p.commit}</code><br />SHA-256 <code>{p.content_sha256}</code></p>
                    {p.dependency_lock.length > 0 && (
                      <ul>
                        {p.dependency_lock.map((dep) => (
                          <li className="market-pin" key={dep.id}><code>{dep.id}</code> · v{dep.version}<br />Git <code>{dep.commit_sha}</code><br />SHA-256 <code>{dep.content_sha256}</code></li>
                        ))}
                      </ul>
                    )}
                  </details>
                </details>
              </li>
            ))}
          </ol>
        );
        return (
          <fieldset disabled={saving || readOnly} className="market-setup">
            <legend className="market-sr">{en ? "Install options" : "安装选项"}</legend>
            {preview.packages.some((p) => p.requiresWorkspace) && (
              <section>
                <h3>{en ? "Local working folder" : "本地工作目录"}</h3>
                <DirectoryPickerField title={en ? "Choose working directory accessible by this MCP" : "选择资源可访问的工作目录"}
                  value={options.workspace ?? preview.effectiveOptions?.workspace ?? ""} onChange={(workspace) => edit({ ...options, workspace })} />
              </section>
            )}
            {conflictEntries.length > 0 && (
              <section className="market-conflict-section" aria-label={en ? "Resolve update conflicts" : "处理更新字段冲突"}>
                <h3>{en ? "Choose how to resolve local changes" : "检测到本机与新版存在字段冲突"}</h3>
                <p className="market-field-note">{en ? "Pick whether to keep your local value or adopt the new version for each conflicted field:" : "以下字段在本机已修改且市场新版有更新，请选择保留本机或采纳新版："}</p>
                <div className="market-overwrite-list">
                  {conflictEntries.map(({ item, conflicts }) => (
                    <ConflictChoiceCard key={`${item.packageId}:${item.localId}`} item={item} conflicts={conflicts}
                      selectedChoices={options.choices?.[item.packageId]} onSelectChoice={(fieldId, choice) => setConflictChoice(item.packageId, fieldId, choice)} en={en} />
                  ))}
                </div>
              </section>
            )}
            {unconfirmedOverwrites.length > 0 && (
              <section className="market-overwrite-section">
                <h3>{en ? "Existing local configuration found" : "本机已有同名配置，请选择处理方式"}</h3>
                <p className="market-field-note">{en ? "Choose whether to keep your existing local configuration or save this item as a new copy:" : "你可以保留本机现有配置，或另存为新副本避免覆盖："}</p>
                <div className="market-overwrite-list">
                  {unconfirmedOverwrites.map((c) => (
                    <OverwriteCard key={`${c.packageId}/${c.target.kind}/${c.target.id}`} change={c} pkgName={pkgNameById.get(c.packageId)}
                      confirmed={Boolean(c.confirmationId && options.confirmations?.includes(c.confirmationId))}
                      onConfirm={() => c.confirmationId && confirmOverwrite(c.confirmationId)}
                      onKeepExisting={c.canKeepExisting ? () => keepExistingPkg(c.packageId) : undefined}
                      onSaveAsNewCopy={c.suggestedLocalId ? () => saveAsNewCopy(c.packageId, c.suggestedLocalId!) : undefined} en={en} />
                  ))}
                </div>
              </section>
            )}
            {keptIds.length > 0 && (
              <section className="market-kept-section">
                <p className="market-field-note">{en ? "Keeping existing local config (unchanged):" : "已选择保留本机现有配置（本次不会修改）："}</p>
                <ul className="market-kept-list">
                  {keptIds.map((pkgId) => (
                    <li key={pkgId} className="market-kept-row">
                      <span>{pkgNameById.get(pkgId) ?? pkgId}</span>
                      <Button size="small" variant="quiet" onClick={() => unkeepExistingPkg(pkgId)}>{en ? "Change choice" : "改回查看选项"}</Button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {hasPluginRelease ? (
              <section><h3>{en ? "Release & publisher details" : "发行与发布者详情"}</h3>{packageList}</section>
            ) : (
              <section>
                <details className="market-advanced-disclosure" open={hasPackageAlert || undefined}>
                  <summary>{en ? `Local ID & bundled items (${preview.packages.length})` : `自定义本机 ID 与包含资源（${preview.packages.length} 项）`}</summary>
                  <p className="market-field-note">{en ? "Default local IDs work out of the box. Expand only if you want to rename a local ID or inspect checksums." : "默认直接一键落盘；仅在需要修改本机 ID 或核对校验信息时展开调整。"}</p>
                  {packageList}
                </details>
              </section>
            )}
            {normalChanges.length > 0 && (
              <section>
                <details className="market-meta-disclosure">
                  <summary>{summarizeLocalChanges(normalChanges, en)}</summary>
                  <ul className="market-changes">
                    {normalChanges.map((c) => <ChangeRow key={`${c.packageId}/${c.target.kind}/${c.target.id}`} change={c} pkgName={pkgNameById.get(c.packageId)} en={en} />)}
                  </ul>
                </details>
              </section>
            )}
            {visibleIssues.length > 0 && (
              <section className="market-issue" aria-label={en ? "Required before installation" : "安装前需处理"}>
                <h3>{en ? "Required before installation" : "安装前需处理"}</h3>
                <ul>
                  {visibleIssues.map((issue, i) => (
                    <li key={i} data-issue-code={issue.code}>
                      {formatMarketIssueMessage(issue, en)}
                      {issue.packageId && <small> {pkgNameById.get(issue.packageId) ?? issue.packageId}</small>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </fieldset>
        );
      })()}

      {invalidRelease && !preview?.issues.length && (
        <p className="market-issue" role="alert">{en ? "This plugin release cannot be installed. Refresh its verification details." : "当前插件发行未通过采用检查，请重新预览。"}</p>
      )}

      <div className="market-actions">
        {!isLocalPlugin && (showSetupForm ? (
          <>
            <Button variant="primary" data-action="market-install-primary" disabled={!canSubmit || (alreadyInstalledUpToDate && !hasWriteChanges)} busy={saving} onClick={handlePrimaryInstallClick}>
              {primaryButtonLabel}
            </Button>
            {(alreadyInstalledUpToDate || (reinstallExpanded && installedCopies.length > 0 && !hasPendingUpgrade)) && (
              <Button variant="quiet" disabled={saving} onClick={() => { setReinstallExpanded(false); setOptions({}); }}>{en ? "Collapse options" : "收起选项"}</Button>
            )}
          </>
        ) : (
          <Button size="small" variant="quiet" disabled={saving} onClick={() => setReinstallExpanded(true)}>{en ? "Install another copy or adjust local ID" : "另装新副本或调整本机 ID"}</Button>
        ))}
        {isLocalPlugin && installedCopies.length === 0 && onManageInstalled && (
          <Button size="small" variant="primary" data-action="market-goto-installed" disabled={saving} onClick={() => onManageInstalled(preview?.target.pluginRelease?.pluginId)}>
            {en ? "Plugins & Market → Installed ↗" : "前往插件与市场 → 已安装"}
          </Button>
        )}
        {!isLocalPlugin && (error || actionFailed || blockingIssues.length > 0 || invalidRelease) ? <Button disabled={saving} onClick={retry}>{en ? "Refresh preview" : "重新预览"}</Button> : null}
        <Button variant="quiet" disabled={saving} onClick={onCancel}>{alreadyInstalledUpToDate ? (en ? "Back to market" : "返回市场") : (en ? "Cancel" : "取消")}</Button>
      </div>

      <LightDialog open={securityConfirmOpen} size="sm" busy={saving}
        eyebrow={en ? "Community security confirmation" : "社区资源安全确认"}
        title={en ? "Confirm before downloading" : "下载前安全确认"}
        onClose={() => { if (!saving) setSecurityConfirmOpen(false); }}
        footer={
          <div className="market-security-dialog-foot">
            <Button size="small" variant="quiet" disabled={saving} onClick={() => setSecurityConfirmOpen(false)}>{en ? "Cancel" : "取消"}</Button>
            <Button size="small" variant="primary" data-action="market-security-confirm" busy={saving}
              onClick={() => void executeInstall(unconfirmedReviews.map((r) => r.confirmationId))}>
              {en ? "Confirm & download" : "确认安全并下载"}
            </Button>
          </div>
        }
      >
        <div className="market-security-dialog-body">
          <p className="market-security-lead">
            {en ? "This download includes community-maintained executable plugin or MCP tool(s). Review the source and execution details before installing:" : "本次下载包含社区维护的可执行插件或 MCP 工具，将在本机运行命令或连接外部服务，请核对来源后确认下载："}
          </p>
          {securityPackages.map((pkg) => {
            const mcp = pkg.mcpSource;
            const rel = pkg.communityPluginRelease;
            const pr = pkg.pluginRelease;
            const trustLabel = formatPublisherTrustStatus(rel?.localTrustStatus, en);
            const credKeys = [...(mcp?.envKeys ?? []), ...(mcp?.headerKeys ?? [])];
            return (
              <div key={pkg.id} className="market-security-card">
                <div className="market-security-card-head">
                  <strong>{pkg.name}</strong>
                  <span className="market-blueprint-pill">{marketTypeName(pkg.type, en)}</span>
                </div>
                <DlRows rows={[
                  (rel?.ownerGithub || pkg.ownerGithub) && [en ? "Source" : "来源", `@${rel?.ownerGithub || pkg.ownerGithub}`],
                  pr && [en ? "Signature" : "宿主验签", pr.signatureValid ? (en ? "Verified" : "通过") : (en ? "Failed" : "未通过")],
                  trustLabel && [en ? "Publisher trust" : "发布者信任", trustLabel],
                  rel?.catalogPublisherSpkiSha256 && [en ? "Publisher SPKI" : "发布者指纹", <code>{rel.catalogPublisherSpkiSha256.slice(0, 16)}…</code>],
                  pr && [en ? "Platform" : "目标平台", `${pr.target} · ${pr.targetCompatible ? (en ? "Compatible" : "兼容") : (en ? "Incompatible" : "不兼容")}`],
                  mcp?.transport && [en ? "Transport" : "传输方式", <code>{mcp.transport}</code>],
                  mcp?.command && [en ? "Command" : "执行命令", <code>{[mcp.command, ...(mcp.args ?? [])].join(" ")}</code>],
                  mcp?.url && [en ? "Endpoint" : "服务地址", <code>{mcp.url}</code>],
                  credKeys.length > 0 && [en ? "Credentials" : "凭据键", <code>{credKeys.join(", ")}</code>],
                  rel && [en ? "Source repo" : "源码提交", <>{rel.sourceRepo} · <code>{rel.sourceCommit.slice(0, 12)}</code></>],
                  rel && [en ? "Isolation" : "运行隔离", rel.isolationSupport === "enforced" ? (en ? "Enforced" : "已启用") : (en ? "Unsupported" : "不支持")],
                  rel && rel.egressHosts.length > 0 && [en ? "Egress hosts" : "出站主机", rel.egressHosts.join(", ")],
                ]} />
              </div>
            );
          })}
          {(() => {
            const coveredPkgIds = new Set(securityPackages.map((p) => p.id));
            const extraReviews = unconfirmedReviews.filter((r) => !coveredPkgIds.has(r.packageId));
            return extraReviews.length > 0 ? (
              <ul className="market-security-review-list">
                {extraReviews.map((r) => (
                  <li key={r.confirmationId}>
                    <strong>{formatReviewLabel(r.kind, en)}</strong>
                    {r.value ? <span> · {r.value}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null;
          })()}
        </div>
      </LightDialog>
    </section>
  );
}

function CommunityReleaseDetails({ release, en, review }: {
  release: NonNullable<MarketPackage["communityPluginRelease"]>; en: boolean; review?: () => void;
}) {
  const status = release.isolationSupport === "enforced" ? (en ? "Enforced" : "已启用") : (en ? "Unsupported on this host" : "当前宿主不支持");
  return (
    <section>
      <h4>{en ? "Community publisher" : "社区发布者"}</h4>
      {release.revocationStatus !== "clear" && (
        <p className="market-issue" role="status">
          <MarketReleaseNotice severity={release.revocationStatus} reason={release.revocationReason} fixedVersion={release.fixedVersion} en={en} />
        </p>
      )}
      <DlRows rows={[
        [en ? "Publisher" : "发布者", `@${release.ownerGithub} · ${release.ownerGithubId}`],
        [en ? "Source commit" : "固定源码", <>{release.sourceRepo} · <code>{release.sourceCommit}</code></>],
        [en ? "Build evidence" : "构建证明", release.buildMode],
        [en ? "SPKI SHA-256" : "发布者 SPKI", <code>{release.catalogPublisherSpkiSha256}</code>],
        release.localPinnedSpkiSha256 && release.localTrustStatus === "key-rotated" && [en ? "Pinned SPKI" : "本机已信任 SPKI", <code>{release.localPinnedSpkiSha256}</code>],
        [en ? "Isolation" : "运行隔离", status],
        [en ? "Capabilities" : "能力", `${release.declaredCapabilities.join(", ")} ${release.declaredRuntimeTarget ?? ""}`.trim()],
        [en ? "Egress hosts" : "出站主机", release.egressHosts.join(", ") || (en ? "None" : "无")],
      ]} />
      {review && (
        <Button size="small" variant="primary" onClick={review}>
          {release.localTrustStatus === "key-rotated" ? (en ? "Review key rotation" : "复核发布者换钥") : (en ? "Review publisher trust" : "复核发布者信任")}
        </Button>
      )}
    </section>
  );
}
