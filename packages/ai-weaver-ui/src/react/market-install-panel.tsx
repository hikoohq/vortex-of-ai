import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasIdentityNamePlaceholder, resolveIdentityNameTemplate } from "@hikoo-core/ai-law-contracts";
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
import { DirectoryPickerField, Select } from "./inputs.js";
import { PaperSelect } from "./paper-select.js";
import { usePaperToast } from "./paper-toast.js";
import { HarnessManagerPanel } from "./harness-manager.js";
import { blocksMarketAdoption, marketPin, marketTypeName } from "./market-model.js";
import { MarketPackageFields } from "./market-package-fields.js";
import { MarketReleaseNotice } from "./market-release-notice.js";
import { MarketOrgChartView } from "./market-org-chart-view.js";
import { sameMarketPin, type MarketChange, type MarketGroupTemplateSource, type MarketInstaller, type MarketInstallResult, type MarketOptions, type MarketPluginRelease,
  type MarketPackage, type MarketPin, type MarketPreview, type MarketPreviewRequest, type MarketRelease, type MarketTarget } from "./market-preview-model.js";

const actionLabels = { create: "新建", reuse: "沿用", replace: "更新" };

const targetKindLabels: Record<string, string> = {
  identity: "身份配置",
  "group-template": "项目组模板",
  secretary: "秘书配置",
  skill: "Skill 技能",
  mcp: "MCP 工具",
  gateway: "网关配置",
  plugin: "插件",
};

function targetKindName(kind: string, en = false): string {
  if (en) return kind;
  return targetKindLabels[kind] ?? kind;
}

const fieldLabelsByKind: Record<string, Record<string, string>> = {
  identity: {
    id: "身份 ID",
    name: "显示名称",
    avatar: "头像",
    description: "说明",
    harness: "绑定本机 AI 引擎",
    model: "模型",
    reasoningEffort: "思考强度",
    accountId: "绑定官方账号",
    gateway: "选择模型网关",
    tools: "挂载工具与组合",
    systemPrompt: "系统提示词",
  },
  gateway: {
    id: "网关 ID",
    name: "显示名称",
    description: "简介说明",
    protocol: "接入协议",
    upstreamUrl: "上游地址",
    authMode: "认证方式",
    authHeader: "鉴权请求头",
    authPrefix: "鉴权前缀",
    headers: "自定义请求头",
    defaultModel: "默认模型",
    models: "模型映射",
    timeoutMs: "超时时间",
    strategy: "调度策略",
    routes: "成员供应商路线",
    virtualModels: "虚拟模型目录",
    failover: "故障转移策略",
  },
  mcp: {
    id: "MCP ID",
    name: "名称",
    description: "说明",
    transport: "传输方式",
    type: "传输方式",
    command: "可执行命令",
    args: "启动参数",
    cwd: "工作目录",
    env: "环境变量",
    url: "服务地址 URL",
    headers: "请求头",
  },
  skill: {
    id: "Skill ID",
    name: "显示名称",
    description: "说明",
  },
  "group-template": {
    id: "模板 ID",
    name: "模板名称",
    description: "模板说明",
    leadMemberId: "默认负责人",
    members: "成员岗位",
    rules: "默认组规矩",
    sharedTools: "全组共享工具",
  },
  secretary: {
    id: "秘书 ID",
    name: "秘书名称",
    avatar: "秘书头像",
    bio: "一句话人设简介",
    description: "一句话人设简介",
    identity: "绑定标准 Hikoo 身份",
    identityId: "绑定标准 Hikoo 身份",
    soul: "风格与边界",
    memory: "初始记忆",
  },
};

const fallbackFieldLabels: Record<string, string> = {
  id: "本地 ID",
  name: "显示名称",
  description: "说明",
  specVersion: "规范版本",
};

function formatFieldLabel(targetKind: string, path: string): string {
  const clean = path.replace(/^\//, "");
  return fieldLabelsByKind[targetKind]?.[clean] ?? fallbackFieldLabels[clean] ?? clean;
}

function summarizeLocalChanges(changes: readonly MarketChange[], en: boolean): string {
  const created = changes.filter((c) => c.action === "create").length;
  const reused = changes.filter((c) => c.action === "reuse").length;
  if (en) {
    const parts: string[] = [];
    if (created > 0) parts.push(`create ${created}`);
    if (reused > 0) parts.push(`reuse ${reused}`);
    return `This install will ${parts.join(" and ")} local item(s) (view details)`;
  }
  const parts: string[] = [];
  if (created > 0) parts.push(`新建 ${created} 项`);
  if (reused > 0) parts.push(`复用 ${reused} 项`);
  return `本次将在本机${parts.join("、")}配置（查看写入明细）`;
}

function PluginReleaseDetails({ release, en }: { release: MarketPluginRelease; en: boolean }) {
  const action = { install: "安装", upgrade: "升级", reinstall: "重新安装", "downgrade-blocked": "已阻止降级" };
  return <dl className="market-plugin-release">
    <dt>{en ? "Plugin" : "原生插件"}</dt><dd><code>{release.pluginId}</code> · {release.version}</dd>
    <dt>{en ? "Platform" : "目标平台"}</dt><dd>{release.target} · {release.targetCompatible ? (en ? "Compatible" : "兼容") : (en ? "Incompatible" : "不兼容")}</dd>
    {release.action && <><dt>{en ? "Action" : "本次操作"}</dt><dd>{en ? release.action : action[release.action]}</dd></>}
    {release.activeVersion && <><dt>{en ? "Active version" : "本机活动版本"}</dt><dd>{release.activeVersion} {release.activeTarget}</dd></>}
    {release.activeSha256 && <><dt>{en ? "Active archive SHA-256" : "本机活动归档 SHA-256"}</dt><dd><code>{release.activeSha256}</code></dd></>}
    <dt>{en ? "Archive SHA-256" : "归档 SHA-256"}</dt><dd><code>{release.archiveSha256}</code></dd>
    {release.publisherFingerprint && <><dt>{en ? "Publisher fingerprint" : "发布者指纹"}</dt><dd><code>{release.publisherFingerprint}</code></dd></>}
    <dt>{en ? "Signature" : "宿主验签"}</dt><dd>{release.signatureValid ? (en ? "Verified" : "通过") : (en ? "Failed" : "失败")}</dd>
  </dl>;
}

function showValue(value: unknown, fieldPath?: string, harnessNames?: ReadonlyMap<string, string>) {
  if (value === undefined) return "未设置";
  if (typeof value === "string") {
    if (fieldPath === "harness" && harnessNames?.has(value)) {
      return `${harnessNames.get(value)}（${value}）`;
    }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

function renderFieldDiffValue(
  value: unknown,
  fieldPath: string,
  harnessNames: ReadonlyMap<string, string> | undefined,
  displayName: string | undefined,
  en: boolean,
) {
  if (shouldRenderAvatarPreview(value, fieldPath)) {
    return <AvatarValuePreview value={value} name={displayName} en={en} />;
  }
  return <pre>{showValue(value, fieldPath, harnessNames)}</pre>;
}

function ChangeRow({
  change,
  pkgName,
  harnessNames,
  en,
}: {
  change: MarketChange;
  pkgName?: string;
  harnessNames?: ReadonlyMap<string, string>;
  en: boolean;
}) {
  const kindLabel = targetKindName(change.target.kind, en);
  const title = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const avatarLabel = pkgName || change.target.id;
  return <li>
    <span className="market-change-action">{actionLabels[change.action]}</span> {kindLabel} <code>{title}</code>
    {change.fields.length > 0 && <details>
      <summary>{`写入字段（${change.fields.length} 项）`}</summary>
      <table className="market-diff"><thead><tr><th>配置项</th><th>将写入的值</th></tr></thead>
        <tbody>{change.fields.map(field => <tr key={field.path}>
          <th>{formatFieldLabel(change.target.kind, field.path)}</th>
          <td>{renderFieldDiffValue(field.after, field.path, harnessNames, avatarLabel, en)}</td>
        </tr>)}</tbody>
      </table>
    </details>}
  </li>;
}

function OverwriteCard({
  change,
  pkgName,
  harnessNames,
  confirmed,
  onConfirm,
  onKeepExisting,
  onSaveAsNewCopy,
  en,
}: {
  change: MarketChange;
  pkgName?: string;
  harnessNames?: ReadonlyMap<string, string>;
  confirmed: boolean;
  onConfirm: () => void;
  onKeepExisting?: () => void;
  onSaveAsNewCopy?: () => void;
  en: boolean;
}) {
  const kindLabel = targetKindName(change.target.kind, en);
  const displayName = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const avatarLabel = pkgName || change.target.id;
  return (
    <div className="market-overwrite-card">
      <div className="market-overwrite-head">
        <strong>{en ? `Existing ${kindLabel}: ${displayName}` : `本机已有${kindLabel}「${displayName}」`}</strong>
        <span className="market-overwrite-count">
          {en ? `${change.fields.length} field(s) differ` : `有 ${change.fields.length} 项配置不同`}
        </span>
      </div>
      {change.fields.length > 0 && (
        <table className="market-diff">
          <thead>
            <tr>
              <th>{en ? "Field" : "配置项"}</th>
              <th>{en ? "Current local value" : "本机当前"}</th>
              <th>{en ? "After update" : "更新后"}</th>
            </tr>
          </thead>
          <tbody>
            {change.fields.map(field => (
              <tr key={field.path}>
                <th>{formatFieldLabel(change.target.kind, field.path)}</th>
                <td>{renderFieldDiffValue(field.before, field.path, harnessNames, avatarLabel, en)}</td>
                <td>{renderFieldDiffValue(field.after, field.path, harnessNames, avatarLabel, en)}</td>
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
          {onKeepExisting && (
            <Button size="small" variant="quiet" onClick={onKeepExisting}>
              {en ? "Keep existing local config" : "保留本机现有配置（不修改）"}
            </Button>
          )}
          {onSaveAsNewCopy && change.suggestedLocalId && (
            <Button size="small" variant="quiet" onClick={onSaveAsNewCopy}>
              {en ? `Save as new copy (${change.suggestedLocalId})` : `另存为新副本（${change.suggestedLocalId}）`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function TemplateBlueprintOverview({
  preview,
  en,
}: {
  preview: MarketPreview;
  en: boolean;
}) {
  const [groupViewMode, setGroupViewMode] = useState<"chart" | "list">("chart");
  const target = preview.target;
  const packageByTargetKey = new Map<string, MarketPackage>();
  const packageBySlug = new Map<string, MarketPackage>();
  for (const pkg of preview.packages) {
    for (const t of pkg.targets) {
      packageByTargetKey.set(`${t.kind}:${t.id}`, pkg);
    }
    const slug = pkg.id.includes("/") ? pkg.id.slice(pkg.id.indexOf("/") + 1) : pkg.id;
    packageBySlug.set(`${pkg.type}:${slug}`, pkg);
  }

  if (target.groupSource) {
    const group = target.groupSource;
    const leadMember = group.members.find((m) => m.id === group.leadMemberId);
    const patrolMember = group.patrol?.memberId
      ? group.members.find((m) => m.id === group.patrol?.memberId)
      : undefined;
    const resolveMemberIdentity = (member: { identity?: string; harness?: string }) => {
      const identPkg = member.identity
        ? (packageByTargetKey.get(`identity:${member.identity}`)
          ?? packageBySlug.get(`identity_template:${member.identity}`))
        : undefined;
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
              <button
                type="button"
                role="tab"
                aria-selected={groupViewMode === "chart"}
                className={`moc-view-tab${groupViewMode === "chart" ? " is-active" : ""}`}
                onClick={() => setGroupViewMode("chart")}
              >
                {en ? "Org Chart" : "架构图"}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={groupViewMode === "list"}
                className={`moc-view-tab${groupViewMode === "list" ? " is-active" : ""}`}
                onClick={() => setGroupViewMode("list")}
              >
                {en ? "Role List" : "岗位清单"}
              </button>
            </div>
          )}
        </div>
        {group.description && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Description" : "模板简介"}</span>
            <p className="market-blueprint-text">{group.description}</p>
          </div>
        )}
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
                    {member.tools && member.tools.length > 0 && (
                      <div className="market-blueprint-tools">
                        <span className="market-blueprint-tools-label">{en ? "Tools: " : "配备工具："}</span>
                        {member.tools.map((tool) => {
                          const toolPkg = packageByTargetKey.get(`${tool.kind}:${tool.id}`)
                            ?? packageBySlug.get(`${tool.kind}:${tool.id}`);
                          return (
                            <span key={`${tool.kind}:${tool.id}`} className="market-blueprint-tool-tag">
                              {toolPkg ? toolPkg.name : tool.id}
                            </span>
                          );
                        })}
                      </div>
                    )}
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
            <div className="market-blueprint-tools">
              {group.sharedTools.map((tool) => {
                const toolPkg = packageByTargetKey.get(`${tool.kind}:${tool.id}`)
                  ?? packageBySlug.get(`${tool.kind}:${tool.id}`);
                return (
                  <span key={`${tool.kind}:${tool.id}`} className="market-blueprint-tool-tag">
                    {toolPkg ? toolPkg.name : tool.id}
                  </span>
                );
              })}
            </div>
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
    return (
      <section className="market-blueprint" aria-label={en ? "Secretary template contents" : "秘书模板内容预览"}>
        <h3>{en ? "Secretary template contents" : "秘书模板内容"}</h3>
        {showInstalledName && (
          <p className="market-field-note">
            {isDynamicName
              ? en
                ? `Installed display name: ${displayName} (updates dynamically with the bound identity).`
                : `安装后显示名称：「${displayName}」（随当前绑定身份自动更新）。`
              : en
                ? `Installed display name: ${displayName}.`
                : `安装后显示名称：「${displayName}」。`}
          </p>
        )}
        {sec.description && <p className="market-blueprint-text">{sec.description}</p>}
        {sec.soul && (
          <details className="market-meta-disclosure">
            <summary>{en ? "Style & boundaries" : "风格与边界"}</summary>
            <pre className="market-blueprint-pre">{sec.soul}</pre>
          </details>
        )}
        {sec.memory && (
          <details className="market-meta-disclosure">
            <summary>{en ? "Initial memory" : "初始记忆"}</summary>
            <pre className="market-blueprint-pre">{sec.memory}</pre>
          </details>
        )}
        <p className="market-field-note">
          {en
            ? "New secretaries start disabled; style, boundaries, and initial memory are saved to this secretary's own profile."
            : "新建秘书初始停用，风格与边界及初始记忆会保存在这位秘书自己的档案中。"}
        </p>
      </section>
    );
  }

  if (target.type === "identity_template" && target.identitySource) {
    const ident = target.identitySource;
    if (!ident.description && !ident.systemPrompt && !ident.tools?.length) return null;
    return (
      <section className="market-blueprint" aria-label={en ? "Identity template contents" : "身份模板内容预览"}>
        <h3>{en ? "Identity contents" : "身份内容预览"}</h3>
        {ident.description && <p className="market-blueprint-text">{ident.description}</p>}
        {ident.tools && ident.tools.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Mounted tools: " : "配备工具："}</span>
            {ident.tools.map((tool) => {
              const toolPkg = packageByTargetKey.get(`${tool.kind}:${tool.id}`)
                ?? packageBySlug.get(`${tool.kind}:${tool.id}`);
              return (
                <span key={`${tool.kind}:${tool.id}`} className="market-blueprint-tool-tag">
                  {toolPkg ? toolPkg.name : tool.id}
                </span>
              );
            })}
          </div>
        )}
        {ident.systemPrompt && (
          <details className="market-meta-disclosure">
            <summary>{en ? "View system prompt" : "查看系统提示词"}</summary>
            <pre className="market-blueprint-pre">{ident.systemPrompt}</pre>
          </details>
        )}
      </section>
    );
  }

  if (target.type === "skill" && target.skillSource) {
    const skill = target.skillSource;
    if (!skill.description && !skill.body && !skill.files?.length) return null;
    return (
      <section className="market-blueprint" aria-label={en ? "Skill contents" : "Skill 内容预览"}>
        <h3>{en ? "Skill contents" : "Skill 内容预览"}</h3>
        {skill.description && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Summary" : "技能说明"}</span>
            <p className="market-blueprint-text">{skill.description}</p>
          </div>
        )}
        {skill.files && skill.files.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Included files: " : "包含文件："}</span>
            {skill.files.map((file) => (
              <span key={file} className="market-blueprint-tool-tag">{file}</span>
            ))}
          </div>
        )}
        {skill.body && (
          <details className="market-meta-disclosure" open>
            <summary>{en ? "SKILL.md instructions" : "SKILL.md 正文说明"}</summary>
            <pre className="market-blueprint-pre">{skill.body}</pre>
          </details>
        )}
      </section>
    );
  }

  if (target.type === "mcp" && target.mcpSource) {
    const mcp = target.mcpSource;
    const transportLabels: Record<string, string> = {
      stdio: en ? "Local command (stdio)" : "本机命令运行（stdio）",
      http: en ? "Remote service (HTTP)" : "远程服务（HTTP）",
      sse: en ? "Remote stream (SSE)" : "远程推送流（SSE）",
    };
    const transportLabel = mcp.transport ? (transportLabels[mcp.transport] ?? mcp.transport) : undefined;
    const secretKeys = [...(mcp.envKeys ?? []), ...(mcp.headerKeys ?? [])];
    return (
      <section className="market-blueprint" aria-label={en ? "MCP configuration preview" : "MCP 工具配置预览"}>
        <h3>{en ? "MCP configuration" : "MCP 工具配置预览"}</h3>
        {mcp.description && (
          <div className="market-blueprint-block">
            <span className="market-blueprint-label">{en ? "Description" : "工具说明"}</span>
            <p className="market-blueprint-text">{mcp.description}</p>
          </div>
        )}
        <div className="market-blueprint-meta">
          {transportLabel && (
            <span className="market-blueprint-pill">{en ? "Transport: " : "连接方式："}{transportLabel}</span>
          )}
          {mcp.command && (
            <span className="market-blueprint-pill">
              {en ? "Command: " : "启动命令："}{[mcp.command, ...(mcp.args ?? [])].join(" ")}
            </span>
          )}
          {mcp.url && (
            <span className="market-blueprint-pill">{en ? "Endpoint: " : "服务地址："}{mcp.url}</span>
          )}
        </div>
        {secretKeys.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Required credentials / env: " : "安装后需配置项："}</span>
            {secretKeys.map((key) => (
              <span key={key} className="market-blueprint-tool-tag">{key}</span>
            ))}
          </div>
        )}
      </section>
    );
  }

  if (target.type === "provider_preset" && target.providerSource) {
    const prov = target.providerSource;
    const protoLabels: Record<string, string> = {
      "openai-chat": "OpenAI 通用接口 (openai-chat)",
      "openai-responses": "OpenAI Responses (openai-responses)",
      "anthropic-messages": "Anthropic 接口 (anthropic-messages)",
    };
    const authLabelsMap: Record<string, string> = {
      "api-key": en ? "API Key" : "API 密钥",
      subscription: en ? "Subscription login" : "账号订阅登录",
      none: en ? "No auth" : "无需认证",
    };
    const capPills = [
      prov.capabilities?.listModels ? (en ? "Model discovery" : "支持自动拉取模型列表") : null,
      prov.capabilities?.queryQuota ? (en ? "Quota check" : "支持查询额度") : null,
      prov.capabilities?.classifyError ? (en ? "Error classification" : "支持错误归类") : null,
    ].filter(Boolean) as string[];
    return (
      <section className="market-blueprint" aria-label={en ? "Provider preset overview" : "供应商预设概览"}>
        <h3>{en ? "Provider overview" : "供应商预设概览"}</h3>
        {prov.description && <p className="market-blueprint-text">{prov.description}</p>}
        <div className="market-blueprint-meta">
          {prov.defaultAuthMode && (
            <span className="market-blueprint-pill">
              {en ? "Auth: " : "默认认证："}{authLabelsMap[prov.defaultAuthMode] ?? prov.defaultAuthMode}
            </span>
          )}
          {prov.defaultUpstreamUrl && (
            <span className="market-blueprint-pill">
              {en ? "Default endpoint: " : "默认接口地址："}{prov.defaultUpstreamUrl}
            </span>
          )}
          {prov.defaultModel && (
            <span className="market-blueprint-pill">
              {en ? "Default model: " : "默认模型："}{prov.defaultModel}
            </span>
          )}
        </div>
        {prov.supportedProtocols && prov.supportedProtocols.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Supported protocols: " : "支持协议："}</span>
            {prov.supportedProtocols.map((p) => (
              <span key={p} className="market-blueprint-tool-tag">{en ? p : (protoLabels[p] ?? p)}</span>
            ))}
          </div>
        )}
        {capPills.length > 0 && (
          <div className="market-blueprint-tools">
            <span className="market-blueprint-tools-label">{en ? "Capabilities: " : "支持能力："}</span>
            {capPills.map((cap) => (
              <span key={cap} className="market-blueprint-tool-tag">{cap}</span>
            ))}
          </div>
        )}
      </section>
    );
  }

  return null;
}

const templateTargetKind: Record<string, string> = {
  group_template: "group-template",
  secretary_template: "secretary",
  provider_preset: "gateway",
};

function collectInstalledCopies(pkg?: MarketPackage): Array<{ target: MarketTarget; version: string }> {
  if (!pkg) return [];
  const out: Array<{ target: MarketTarget; version: string }> = [];
  const seen = new Set<string>();
  const push = (kind: string, id: string, version: string) => {
    const key = `${kind}:${id}`;
    if (!id || seen.has(key)) return;
    seen.add(key);
    out.push({ target: { kind, id }, version });
  };
  for (const row of pkg.identityInstances ?? []) push("identity", row.localId, row.base.version);
  for (const row of pkg.skillInstances ?? []) push("skill", row.localId, row.base.version);
  for (const row of pkg.mcpInstances ?? []) push("mcp", row.localId, row.base.version);
  for (const row of pkg.templateInstances ?? []) {
    const kind = templateTargetKind[row.resourceType];
    if (kind) push(kind, row.localId, row.base.version);
  }
  return out;
}

export interface MarketPackageControls<P extends MarketPackage> {
  pkg: P;
  options: MarketOptions;
  current: boolean;
  edit: (options: MarketOptions) => void;
}

export interface MarketInstalledCopy {
  target: MarketTarget;
  version: string;
}

interface Props<P extends MarketPackage> {
  pin: MarketPin;
  versions: readonly MarketRelease[];
  expectedDigest?: string;
  installer: MarketInstaller<P> | null;
  onSelect: (pin: MarketPin) => void;
  active: boolean;
  onCancel: () => void;
  onInstalled: (result: Extract<MarketInstallResult<P>, { ok: true }>) => void | Promise<void>;
  onBusy: (busy: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  renderTargetOverview?: (pkg: P) => ReactNode;
  renderInstalledActions?: (copy: MarketInstalledCopy, ctx: MarketPackageControls<P> & { totalCopies: number }) => ReactNode;
  renderInstalledFooter?: (ctx: MarketPackageControls<P>) => ReactNode;
  renderPackageControls?: (props: MarketPackageControls<P>) => ReactNode;
  renderResultActions?: (pkg: P) => ReactNode;
  onViewLocal?: (target: MarketTarget) => void;
  onUninstallLocal?: (target: MarketTarget, options?: { removeBrowsers?: boolean }) => Promise<void>;
  allowHarnessRegistration?: boolean;
  openHarnessRegistration?: () => Promise<unknown>;
  formatError?: (error: unknown) => string;
  refreshKey?: number;
}

export function MarketInstallPanel<P extends MarketPackage>({
  pin, versions, expectedDigest, installer, onSelect, active, onCancel, onInstalled, onBusy, onDirtyChange,
  renderTargetOverview, renderInstalledActions, renderInstalledFooter, renderPackageControls, renderResultActions,
  onViewLocal, onUninstallLocal, allowHarnessRegistration, openHarnessRegistration, formatError = formatVortexError, refreshKey = 0,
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
  const [manageHarness, setManageHarness] = useState(false);
  const [manageHarnessSeq, setManageHarnessSeq] = useState(0);
  const [confirmUninstall, setConfirmUninstall] = useState<MarketTarget | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);
  const [reinstallExpanded, setReinstallExpanded] = useState(false);
  const savingRef = useRef(false);
  const wasActiveRef = useRef(active);
  const request = useMemo<MarketPreviewRequest>(() => Object.keys(options).length ? { ...pin, options } : { ...pin }, [pin, options, active, installer, expectedDigest]);
  const preview = reply && sameMarketPin(reply.request, pin) ? reply.preview : undefined;
  const current = reply?.request === request && reply.attempt === attempt && reply.refreshKey === refreshKey;
  const stalePreviewOnError = Boolean(error && preview && !current);
  const pinnedRelease = versions.find(release => sameMarketPin(marketPin(release), pin));
  const readOnly = blocksMarketAdoption(pinnedRelease?.revocation?.severity)
    || blocksMarketAdoption(preview?.target.communityPluginRelease?.revocationStatus);
  const choices = versions.filter(release => release.id === pin.id && !blocksMarketAdoption(release.revocation?.severity)
    && !(release === pinnedRelease && readOnly));
  const selectedIndex = choices.findIndex(release => release === pinnedRelease);

  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!wasActive && active && installed && !readingBack) {
      setInstalled(undefined);
      setReadbackError("");
      setReinstallExpanded(false);
      setAttempt(value => value + 1);
    }
  }, [active, installed, readingBack]);

  useEffect(() => {
    if (!active || !installer || installed) return;
    let live = true;
    setError("");
    setActionFailed(false);
    // Cancelling the timer also coalesces hash/focus delivery and StrictMode's mount probe.
    const timeout = window.setTimeout(() => {
      void installer.preview(request).then(next => {
        if (!live) return;
        if (!sameMarketPin(next.pin, pin) || !sameMarketPin(next.target, pin) || !next.previewId ||
          (expectedDigest !== undefined && next.target.content_sha256 !== expectedDigest)) {
          throw Error(en ? "Preview does not match the selected release." : "预览返回的资源 ID、版本或提交与所选快照不符。");
        }
        setReply({ request, attempt, refreshKey, preview: next });
      }).catch(failure => { if (live) setError(formatError(failure)); });
    }, request.options ? 160 : 0);
    return () => { live = false; window.clearTimeout(timeout); };
  }, [active, installer, installed, pin, request, attempt, refreshKey, en, formatError, expectedDigest]);

  function retry() {
    setError("");
    setActionFailed(false);
    setAttempt(value => value + 1);
  }

  function edit(next: MarketOptions) {
    setError("");
    setActionFailed(false);
    setOptions((previous) => {
      let keepExisting = next.keepExisting;
      if (keepExisting && keepExisting.length > 0) {
        const changed = new Set<string>();
        const prevHarnesses = previous.harnesses ?? {};
        const nextHarnesses = next.harnesses ?? {};
        const harnessKeys = new Set([...Object.keys(prevHarnesses), ...Object.keys(nextHarnesses)]);
        for (const pkgId of keepExisting) {
          if (previous.localIds?.[pkgId] !== next.localIds?.[pkgId]) changed.add(pkgId);
          if (JSON.stringify(previous.identities?.[pkgId] ?? null) !== JSON.stringify(next.identities?.[pkgId] ?? null)) {
            changed.add(pkgId);
          }
          if (JSON.stringify(previous.providers?.[pkgId] ?? null) !== JSON.stringify(next.providers?.[pkgId] ?? null)) {
            changed.add(pkgId);
          }
          if (JSON.stringify(previous.routes?.[pkgId] ?? null) !== JSON.stringify(next.routes?.[pkgId] ?? null)) {
            changed.add(pkgId);
          }
          const prefix = `${pkgId}::`;
          for (const key of harnessKeys) {
            if (key.startsWith(prefix) && prevHarnesses[key] !== nextHarnesses[key]) {
              changed.add(pkgId);
              break;
            }
          }
        }
        if (changed.size > 0) {
          const filtered = keepExisting.filter((id) => !changed.has(id));
          keepExisting = filtered.length > 0 ? filtered : undefined;
        }
      }
      return { ...next, keepExisting, confirmations: [] };
    });
  }

  function confirm(id: string) {
    setOptions(previous => {
      const checks = new Set(previous.confirmations);
      if (checks.has(id)) checks.delete(id);
      else checks.add(id);
      return { ...previous, confirmations: [...checks] };
    });
  }

  function keepExistingPkg(packageId: string) {
    setError("");
    setActionFailed(false);
    setOptions(previous => {
      const kept = new Set(previous.keepExisting ?? []);
      kept.add(packageId);
      const nextLocalIds = previous.localIds ? { ...previous.localIds } : undefined;
      if (nextLocalIds) delete nextLocalIds[packageId];
      return {
        ...previous,
        keepExisting: [...kept],
        localIds: nextLocalIds && Object.keys(nextLocalIds).length > 0 ? nextLocalIds : undefined,
        confirmations: [],
      };
    });
  }

  function unkeepExistingPkg(packageId: string) {
    setError("");
    setActionFailed(false);
    setOptions(previous => {
      const kept = (previous.keepExisting ?? []).filter((id) => id !== packageId);
      return {
        ...previous,
        keepExisting: kept.length > 0 ? kept : undefined,
        confirmations: [],
      };
    });
  }

  function saveAsNewCopy(packageId: string, nextLocalId: string) {
    setError("");
    setActionFailed(false);
    setOptions(previous => {
      const kept = (previous.keepExisting ?? []).filter((id) => id !== packageId);
      return {
        ...previous,
        keepExisting: kept.length > 0 ? kept : undefined,
        localIds: { ...previous.localIds, [packageId]: nextLocalId },
        confirmations: [],
      };
    });
  }

  async function readBack(result: Extract<MarketInstallResult<P>, { ok: true }>) {
    setReadbackError("");
    setReadingBack(true);
    try {
      await onInstalled(result);
    } catch (failure) {
      setReadbackError(formatError(failure));
    } finally {
      setReadingBack(false);
    }
  }

  const targetAvatar = useMemo(() => {
    const explicit = preview?.target.identitySource?.avatar ?? preview?.target.secretarySource?.avatar;
    if (explicit && resolveAvatarSrc(explicit)) return explicit;
    if (!preview) return undefined;
    for (const change of preview.changes) {
      if (change.packageId !== preview.target.id) continue;
      const avatarField = change.fields.find((field) => isAvatarFieldPath(field.path));
      if (typeof avatarField?.after === "string" && resolveAvatarSrc(avatarField.after)) {
        return avatarField.after;
      }
    }
    if (preview.target.type === "secretary_template") {
      for (const dep of preview.packages) {
        if (dep.id === preview.target.id || dep.type !== "identity_template") continue;
        const inherited = dep.identitySource?.avatar;
        if (inherited && resolveAvatarSrc(inherited)) return inherited;
      }
    }
    return undefined;
  }, [preview]);

  const installedCopies = useMemo(() => collectInstalledCopies(preview?.target), [preview?.target]);
  const hasPendingUpgrade = Boolean(
    preview?.target.skillUpgrade ||
    preview?.target.mcpUpgrade ||
    preview?.target.identityUpgrade ||
    preview?.target.templateUpgrade,
  );
  const hasWriteChanges = Boolean(preview?.changes.some((c) => c.action !== "reuse"));
  const hasUnconfirmedReview = Boolean(preview?.reviews.some((r) => !r.confirmed));
  const userModifiedOptions = useMemo(() => Object.values(options).some((v) => {
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === "object") return Object.keys(v).length > 0;
    return v !== undefined && v !== "";
  }), [options]);
  const panelDirty = userModifiedOptions || Boolean(installed);
  useEffect(() => {
    onDirtyChange?.(panelDirty);
  }, [onDirtyChange, panelDirty]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);
  const alreadyInstalledUpToDate = Boolean(
    preview &&
    installedCopies.length > 0 &&
    !hasPendingUpgrade &&
    !hasWriteChanges &&
    !hasUnconfirmedReview &&
    preview.issues.length === 0 &&
    !userModifiedOptions,
  );
  const showSetupForm = !alreadyInstalledUpToDate || reinstallExpanded;

  function pushActionError(message: string) {
    setActionFailed(true);
    toast.push({ id: "market-install-action-error", tone: "error", text: message });
  }
  async function runUninstall(target: MarketTarget) {
    if (!onUninstallLocal || savingRef.current) return;
    const key = `${target.kind}:${target.id}`;
    savingRef.current = true;
    setUninstallingKey(key);
    setActionFailed(false);
    onBusy(true);
    try {
      await onUninstallLocal(target, target.kind === "identity" ? { removeBrowsers } : undefined);
      setConfirmUninstall(null);
      setRemoveBrowsers(false);
      setReinstallExpanded(false);
      toast.push({ id: "market-uninstall-ok", tone: "ok", text: en ? `Uninstalled “${target.id}”.` : `已卸载「${target.id}」。` });
      setOptions({});
      setAttempt((value) => value + 1);
    } catch (failure) {
      pushActionError(formatError(failure));
    } finally {
      savingRef.current = false;
      setUninstallingKey(null);
      onBusy(false);
    }
  }

  const invalidRelease = preview?.packages.some(p => (p.type === "channel" || p.type === "harness_adapter")
    && (!p.pluginRelease?.signatureValid || !p.pluginRelease.targetCompatible || p.pluginRelease.action === "downgrade-blocked"));
  const ready = active && current && preview?.ready && !readOnly && !invalidRelease && !error && !actionFailed && !installed && !saving;
  async function trustPublisher(pkg: P) {
    if (!bridge || !active || !current || readOnly || savingRef.current || !pkg.communityPluginRelease?.trustIntent) return;
    savingRef.current = true;
    setSaving(true);
    setActionFailed(false);
    onBusy(true);
    try {
      if (await bridge.invoke<boolean>("market.community.trust", { id: pkg.id, version: pkg.version, commit: pkg.commit })) {
        setOptions(previous => ({ ...previous, confirmations: [] }));
        setAttempt(previous => previous + 1);
      }
    } catch (failure) { pushActionError(formatError(failure)); }
    finally { savingRef.current = false; setSaving(false); onBusy(false); }
  }
  async function install() {
    if (!ready || !installer || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    onBusy(true);
    try {
      const result = await installer.install({ ...request, previewId: preview.previewId });
      if (result.ok) {
        if (!sameMarketPin(result.target, pin) || result.target.content_sha256 !== preview.target.content_sha256) {
          throw Error(en ? "Install receipt does not match the selected release." : "采用回执与所选发行不符。");
        }
        setInstalled(result);
        setOptions({});
        await readBack(result);
      } else {
        pushActionError(formatError({
          code: result.error.code,
          message: result.error.message,
          details: { code: result.error.code, ...(result.error.packageId ? { packageId: result.error.packageId } : {}) },
        }));
      }
    } catch (failure) {
      pushActionError(formatError(failure));
    } finally {
      savingRef.current = false;
      setSaving(false);
      onBusy(false);
    }
  }

  if (installed) return <section className="market-inspector" aria-label="安装结果">
    <h2>{en ? "Installed " : "已安装 "}{installed.target.name}</h2>
    <p>{en ? `Installed ${installed.packages.length} item(s).` : `已安装 ${installed.packages.length} 项配置。`}</p>
    <ul>{installed.packages.map(p => <li key={p.id}>{p.name} <code>{p.targets.map(t => t.id).join("、")}</code>
      {!readingBack && !readbackError && renderResultActions?.(p)}
    </li>)}</ul>
    {readingBack && <p role="status">{en ? "Reading local resources…" : "正在读取本机资源…"}</p>}
    {readbackError && <div className="market-issue" role="alert">
      {en ? "Could not read back the local resource. " : "本机资源读回失败。"}{readbackError}
      <Button size="small" onClick={() => void readBack(installed)}>{en ? "Retry readback" : "重试读回"}</Button>
    </div>}
    <Button disabled={saving} onClick={onCancel}>{en ? "Back to market" : "返回市场"}</Button>
  </section>;
  return <section className="market-inspector" aria-label={alreadyInstalledUpToDate ? "已安装资源详情" : "安装预览"}>
    <header>
      <h2>{alreadyInstalledUpToDate ? (en ? "Installed" : "已安装") : (en ? "Installation preview" : "安装预览")}</h2>
      {targetAvatar ? (
        <div className="market-inspector-title-row">
          <AvatarBadge
            src={targetAvatar}
            name={preview?.target.name || pin.id}
            size="xl"
            label={preview?.target.name || pin.id}
          />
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
      <details className="market-meta-disclosure">
        <summary>{en ? "Version & verification details" : "版本与校验详情"}</summary>
        <p className="market-pin">
          ID <code>{pin.id}</code><br/>
          Commit <code>{pin.commit}</code>
          {preview ? <><br/>目录修订 {preview.catalog_revision}</> : null}
        </p>
      </details>
      {readOnly && <p className="market-field-note">{en ? "Read-only preview" : "只读预览"}</p>}
      {pinnedRelease?.revocation && !preview?.target.communityPluginRelease && <p className="market-issue" role="status">
        <MarketReleaseNotice {...pinnedRelease.revocation} en={en}/>
      </p>}
      {choices.length > 0 && (versions.length > 1 || selectedIndex < 0) && <div className="sp-field"><span className="sp-field-label">{en ? "Select version" : "选择版本"}</span>
        <PaperSelect
          label={en ? "Select version" : "选择版本"}
          hideLabel
          block
          allowEmpty={false}
          disabled={saving}
          values={selectedIndex >= 0 ? [String(selectedIndex)] : []}
          placeholder={selectedIndex < 0 ? `${en ? "Linked version" : "链接指定的快照"} · ${pin.version}` : undefined}
          options={choices.map((r, index) => ({
            value: String(index),
            label: `${r.version} · ${r.commit_sha.slice(0, 10)}`,
          }))}
          onChange={next => {
            const value = next[0];
            if (!value) return;
            const release = choices[Number(value)];
            if (release) onSelect(marketPin(release));
          }}
        />
      </div>}
    </header>
    {error && <div role="alert" className="market-issue">
      {error}
      {stalePreviewOnError && <p className="market-field-note">
        {en
          ? "Preview below reflects your previous valid settings; adjust the options above or click Refresh preview."
          : "下方差异预览仍为修改参数前的旧结果；修正上方配置或点击「重新预览」后将刷新。"}
      </p>}
    </div>}
    {!current && !error && <p role="status">{en ? "Checking pinned resources and local settings…" : "正在核验锁定资源与本机配置…"}</p>}
    {preview && installedCopies.length > 0 && (
      <section className="market-installed-box" aria-label={en ? "Installed on this machine" : "已安装在本机"}>
        <h3>{en ? "Installed locally" : "已安装在本机"}</h3>
        <ul className="market-installed-list">
          {installedCopies.map((copy) => {
            const { target, version } = copy;
            const key = `${target.kind}:${target.id}`;
            const confirming = confirmUninstall?.kind === target.kind && confirmUninstall.id === target.id;
            const busyHere = uninstallingKey === key;
            return (
              <li key={key} className="market-installed-row">
                <span className="market-installed-meta">
                  <code>{target.id}</code> <small>v{version}</small>
                </span>
                <span className="market-installed-actions">
                  {onViewLocal && (
                    <Button size="small" variant="quiet" disabled={saving || Boolean(uninstallingKey)} onClick={() => onViewLocal(target)}>
                      {en ? "View local" : "去本地查看"}
                    </Button>
                  )}
                  {renderInstalledActions?.(copy, {
                    pkg: preview.target,
                    options,
                    current,
                    edit,
                    totalCopies: installedCopies.length,
                  })}
                  {onUninstallLocal && !confirming && (
                    <Button
                      size="small"
                      variant="quiet"
                      disabled={saving || Boolean(uninstallingKey)}
                      onClick={() => {
                        setError("");
    setActionFailed(false);
                        setRemoveBrowsers(false);
                        setConfirmUninstall(target);
                      }}
                    >
                      {en ? "Uninstall" : "卸载"}
                    </Button>
                  )}
                </span>
                {confirming && (
                  <div className="market-uninstall-confirm" role="alert">
                    <span>
                      {en
                        ? `Remove local copy “${target.id}”? Existing project groups will not be affected.`
                        : `确定卸载本机副本「${target.id}」？会删除本机对应配置，不影响已创建的项目组。`}
                    </span>
                    {target.kind === "identity" && (
                      <label className="market-check">
                        <input
                          type="checkbox"
                          checked={removeBrowsers}
                          disabled={busyHere || saving}
                          onChange={(e) => setRemoveBrowsers(e.target.checked)}
                        />
                        <span>
                          {en
                            ? "Also delete isolated browser profile (keeps web logins by default for reinstall)"
                            : "同时删除独立浏览器资料（含网站登录态，默认保留以便重装复用）"}
                        </span>
                      </label>
                    )}
                    <span className="market-installed-actions">
                      <Button size="small" variant="danger" busy={busyHere} disabled={saving} onClick={() => void runUninstall(target)}>
                        {en ? "Confirm uninstall" : "确认卸载"}
                      </Button>
                      <Button size="small" variant="quiet" disabled={busyHere} onClick={() => { setRemoveBrowsers(false); setConfirmUninstall(null); }}>
                        {en ? "Cancel" : "取消"}
                      </Button>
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
      const harnessNames = new Map<string, string>();
      for (const h of preview.harnesses) {
        for (const item of [...h.matches, ...h.alternatives]) {
          harnessNames.set(item.id, item.name);
        }
      }
      const isBundle = preview.packages.length > 1;
      const hasPluginRelease = preview.packages.some((p) => Boolean(p.pluginRelease || p.communityPluginRelease));
      const hasPackageAlert = preview.packages.some((p) => Boolean(p.browserProfile?.status === "collision-confirm-required" || p.requiresAuthorization))
        || preview.issues.some((issue) => Boolean(issue.packageId));
      const foldAdvancedPackages = isBundle && !hasPluginRelease;
      const packageList = (
        <ol className="market-packages">{preview.packages.map(p => <li key={p.id}>
          <details open={(!isBundle && p.id === pin.id) || Boolean(p.browserProfile) || undefined}><summary>{p.name} <span>{marketTypeName(p.type, en)} · v{p.version}{p.browserProfile ? (p.browserProfile.status === "auto-isolated" ? (en ? " · isolated ID" : " · 已自动隔离 ID") : p.browserProfile.status === "collision-confirm-required" ? (en ? " · browser profile check" : " · 需确认浏览器资料") : (en ? " · reusing browser profile" : " · 复用已有浏览器资料")) : ""}</span></summary>
            <MarketPackageFields pkg={p} gateways={preview.gateways} options={options} effectiveOptions={preview.effectiveOptions} onChange={edit} />
            {p.pluginRelease && <PluginReleaseDetails release={p.pluginRelease} en={en}/>}
            {p.communityPluginRelease && <CommunityReleaseDetails release={p.communityPluginRelease} en={en}
              review={current && !readOnly && p.communityPluginRelease.trustIntent && bridge ? () => void trustPublisher(p) : undefined}/>}
            {renderPackageControls?.({ pkg: p, options, current, edit })}
            {p.requiresAuthorization && <p className="market-field-note">安装后在本机凭据面板填写 Authorization 的完整值，例如 <code>Bearer &lt;your-token&gt;</code>。运行时原样发送。</p>}
            <details className="market-meta-disclosure">
              <summary>{en ? "Source & checksum details" : "版本校验与依赖明细"}{p.dependency_lock.length > 0 ? `（含 ${p.dependency_lock.length} 项锁定依赖）` : ""}</summary>
              <p className="market-pin"><code>{p.id}</code><br/>Git <code>{p.commit}</code><br/>SHA-256 <code>{p.content_sha256}</code></p>
              {p.dependency_lock.length > 0 && <ul>{p.dependency_lock.map(dep => <li className="market-pin" key={dep.id}>
                <code>{dep.id}</code> · v{dep.version}<br/>Git <code>{dep.commit_sha}</code><br/>SHA-256 <code>{dep.content_sha256}</code>
              </li>)}</ul>}
            </details>
          </details>
        </li>)}</ol>
      );
      const keptIds = options.keepExisting ?? [];
      const overwrites = preview.changes.filter((c) => c.action === "replace" || Boolean(c.confirmationId));
      const normalChanges = preview.changes.filter((c) => c.action !== "replace" && !c.confirmationId);

      return <fieldset disabled={saving || readOnly} className="market-setup">
        <legend className="market-sr">安装选项</legend>
        {preview.packages.some(p => p.requiresWorkspace) && <section><h3>{en ? "Local working folder" : "本地工作目录"}</h3>
          <DirectoryPickerField title="选择资源可访问的工作目录" value={options.workspace ?? preview.effectiveOptions?.workspace ?? ""} onChange={workspace => edit({ ...options, workspace })}/>
        </section>}
        {preview.harnesses.length > 0 && <section><h3>{en ? "Bind local AI engine" : "绑定本机 AI 引擎"}</h3>
          {preview.harnesses.map(h => {
            const selectedVal = options.harnesses?.[h.key] ?? h.harnessId ?? "";
            const missingRecommended = h.matches.length === 0;
            const noLocalHarnessAtAll = h.matches.length === 0 && h.alternatives.length === 0;
            const ownerName = pkgNameById.get(h.packageId) ?? h.packageId;
            return <div key={h.key} className="sp-field">
              <span className="sp-field-label">{ownerName} · 推荐引擎 <code>{h.targetId}</code></span>
              {noLocalHarnessAtAll ? (
                <p className="market-issue" role="status">
                  本机尚未安装并登记任何可用引擎（该模板推荐 <code>{h.targetId}</code>）。请先在本机下载安装至少一个 AI 引擎（如 Claude Code、Codex CLI、Antigravity 等），再点击下方按钮扫描登记。
                </p>
              ) : missingRecommended && !selectedVal ? (
                <p className="market-field-note">
                  本机未检测到推荐引擎 <code>{h.targetId}</code>：可直接在下方选择本机已有引擎改绑，或先下载安装 <code>{h.targetId}</code> 后重新预览。
                </p>
              ) : null}
              <Select
                ariaLabel={`${ownerName} · 推荐 ${h.targetId}`}
                disabled={saving || readOnly || noLocalHarnessAtAll}
                value={selectedVal}
                options={[
                  {
                    value: "",
                    label: h.matches.length
                      ? "选择本机引擎"
                      : h.alternatives.length
                        ? "请选择本机已有引擎改绑…"
                        : "本机暂无已登记引擎（请先下载并登记）",
                  },
                  ...h.matches.map(v => ({ value: v.id, label: `${v.name} · ${v.id}`, description: "匹配推荐引擎" })),
                  ...h.alternatives.map(v => ({ value: v.id, label: `${v.name} · ${v.id} · ${v.targetId}`, description: "跨引擎改绑（需确认）" })),
                ]}
                onChange={value => edit({ ...options, harnesses: { ...options.harnesses, [h.key]: value } })}
              />
            </div>;
          })}
          {openHarnessRegistration ? <>
            <Button size="small" onClick={() => {
              void openHarnessRegistration().catch(() => {
                toast.push({
                  id: "market-harness-window-err",
                  tone: "error",
                  text: en
                    ? "Open the registration form from Hikoo Path or Settings → Local Engines."
                    : "请从 Hikoo「命途」或「设置 → 本机引擎兜底」打开登记表单。",
                });
              });
            }}>去扫描 / 登记本机引擎</Button>
            <p className="market-field-note">如果刚装了新的 AI 工具，点这里扫描并确认信任；完成后回到这里点「重新预览」。</p>
          </> : <>
            {allowHarnessRegistration && (
              <Button
                size="small"
                aria-expanded={manageHarness}
                onClick={() => {
                  setManageHarnessSeq((s) => s + 1);
                  setManageHarness(true);
                }}
              >
                {en ? "Scan / Register local engine" : "扫描 / 登记本机引擎"}
              </Button>
            )}
          </>}
        </section>}
        <section>
          {foldAdvancedPackages ? (
            <details className="market-advanced-disclosure" open={hasPackageAlert || undefined}>
              <summary>
                {en
                  ? `Advanced options: local IDs, models & gateways (${preview.packages.length} bundled items)`
                  : `高级安装选项：自定义本地 ID、模型与网关（含 ${preview.packages.length} 项关联配置）`}
              </summary>
              <p className="market-field-note">
                {en
                  ? "Default IDs and settings work out of the box. Expand any item only if you want to rename its local ID or override its model/gateway."
                  : "默认配置已可直接安装；仅在需要修改本机 ID、单独指定模型或切换网关时再调整以下各项。"}
              </p>
              {packageList}
            </details>
          ) : (
            <>
              <h3>{en ? "Installation settings" : "安装配置"}</h3>
              {preview.packages.length > 1 && <p className="market-field-note">共包含 {preview.packages.length} 项关联资源（按安装顺序排列）</p>}
              {packageList}
            </>
          )}
        </section>
        {preview.reviews.length > 0 && <section><h3>{en ? "Review before installing" : "安装前复核"}</h3>
          {preview.reviews.map(r => {
            const selected = options.confirmations?.includes(r.confirmationId) ?? false;
            const reused = current && r.confirmed && !selected;
            const ownerName = pkgNameById.get(r.packageId);
            return <label className="market-check" key={r.confirmationId}>
              <input type="checkbox" checked={selected || reused} disabled={reused} onChange={() => confirm(r.confirmationId)}/>
              <span>{r.label} · {r.value}<small>{ownerName ? `${ownerName}（${r.packageId}）` : r.packageId}{reused && " · 沿用已复核的配置"}</small></span>
            </label>;
          })}
        </section>}
        {overwrites.length > 0 && (() => {
          const hasKeepOption = overwrites.some((c) => Boolean(c.canKeepExisting));
          const hasCopyOption = overwrites.some((c) => Boolean(c.suggestedLocalId));
          const overwriteHint = hasKeepOption && hasCopyOption
            ? (en
              ? "These items already exist locally with different settings. Choose whether to keep your current config, update it, or save as a separate copy:"
              : "以下配置在你的电脑上已经存在，且与本次安装内容有差异。你可以保留本机现有配置、更新为新配置，或另存为新副本避免覆盖：")
            : hasKeepOption
              ? (en
                ? "These items already exist locally with different settings. Choose whether to keep your current config or confirm updating it:"
                : "以下配置在你的电脑上已经存在，且与本次安装内容有差异。你可以保留本机现有配置，或核对变更后勾选更新：")
              : hasCopyOption
                ? (en
                  ? "These items already exist locally with different settings. Confirm updating them or save as a separate copy:"
                  : "以下配置在你的电脑上已经存在，且与本次安装内容有差异。你可以核对变更后勾选更新，或另存为新副本避免覆盖：")
                : (en
                  ? "These items already exist locally with different settings. Review the changes and check to confirm updating (or change the local ID in options above to keep both):"
                  : "以下配置在你的电脑上已经存在，且与本次安装内容有差异。请核对变更后勾选确认更新（如需保留旧版本，可在上方修改本机 ID）：");
          return (
            <section className="market-overwrite-section">
              <h3>{en ? "Existing local configuration found" : "本机已有同名配置，请选择处理方式"}</h3>
              <p className="market-field-note">{overwriteHint}</p>
              <div className="market-overwrite-list">
                {overwrites.map(c => (
                  <OverwriteCard
                    key={c.packageId + "/" + c.target.kind + "/" + c.target.id}
                    change={c}
                    pkgName={pkgNameById.get(c.packageId)}
                    harnessNames={harnessNames}
                    confirmed={!!c.confirmationId && !!options.confirmations?.includes(c.confirmationId)}
                    onConfirm={() => c.confirmationId && confirm(c.confirmationId)}
                    onKeepExisting={c.canKeepExisting ? () => keepExistingPkg(c.packageId) : undefined}
                    onSaveAsNewCopy={c.suggestedLocalId ? () => saveAsNewCopy(c.packageId, c.suggestedLocalId!) : undefined}
                    en={en}
                  />
                ))}
              </div>
            </section>
          );
        })()}
        {keptIds.length > 0 && (
          <section className="market-kept-section">
            <p className="market-field-note">
              {en ? "Keeping existing local config (unchanged):" : "已选择保留本机现有配置（本次安装不会修改）："}
            </p>
            <ul className="market-kept-list">
              {keptIds.map((pkgId) => {
                const name = pkgNameById.get(pkgId) ?? pkgId;
                return (
                  <li key={pkgId} className="market-kept-row">
                    <span>{name}</span>
                    <Button size="small" variant="quiet" onClick={() => unkeepExistingPkg(pkgId)}>
                      {en ? "Change choice" : "改回查看差异"}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        {normalChanges.length > 0 && (
          <section>
            <details className="market-meta-disclosure">
              <summary>{summarizeLocalChanges(normalChanges, en)}</summary>
              <ul className="market-changes">
                {normalChanges.map(c => (
                  <ChangeRow
                    key={c.packageId + "/" + c.target.kind + "/" + c.target.id}
                    change={c}
                    pkgName={pkgNameById.get(c.packageId)}
                    harnessNames={harnessNames}
                    en={en}
                  />
                ))}
              </ul>
            </details>
          </section>
        )}
        {preview.issues.length > 0 && <section className="market-issue" aria-label="待处理问题"><h3>{en ? "Required before installation" : "安装前需处理"}</h3>
          <ul>{preview.issues.map((issue, i) => <li key={i}>{issue.message} <code>{issue.code}</code>
            {issue.packageId && <small>{pkgNameById.get(issue.packageId) ?? issue.packageId}</small>}</li>)}</ul>
        </section>}
      </fieldset>;
    })()}
    {invalidRelease && !preview?.issues.length && <p className="market-issue" role="alert">{en ? "This plugin release cannot be installed. Refresh its verification details." : "当前插件发行未通过采用检查，请重新预览。"}</p>}
    <div className="market-actions">
      {showSetupForm ? (
        <>
          <Button variant="primary" disabled={!ready || (alreadyInstalledUpToDate && !hasWriteChanges)} busy={saving} onClick={() => void install()}>
            {alreadyInstalledUpToDate && !hasWriteChanges
              ? (en ? "No changes to apply" : "当前配置无改动")
              : installedCopies.length > 0 && hasWriteChanges
                ? (en ? "Apply changes" : "应用配置并安装")
                : (en ? "Confirm installation" : "确认安装")}
          </Button>
          {(alreadyInstalledUpToDate || (reinstallExpanded && installedCopies.length > 0 && !hasPendingUpgrade)) && (
            <Button variant="quiet" disabled={saving} onClick={() => { setReinstallExpanded(false); setOptions({}); }}>
              {en ? "Collapse options" : "收起安装配置"}
            </Button>
          )}
        </>
      ) : (
        <Button size="small" variant="quiet" disabled={saving} onClick={() => setReinstallExpanded(true)}>
          {en ? "Install another copy or adjust configuration" : "另装新副本或调整配置"}
        </Button>
      )}
      {(error || actionFailed || preview?.issues.length || invalidRelease) ? <Button disabled={saving} onClick={retry}>{en ? "Refresh preview" : "重新预览"}</Button> : null}
      <Button variant="quiet" disabled={saving} onClick={onCancel}>{alreadyInstalledUpToDate ? (en ? "Back to market" : "返回市场") : (en ? "Cancel" : "取消")}</Button>
    </div>
    {allowHarnessRegistration && manageHarness && (
      <div className="market-harness-overlay" role="dialog" aria-modal="true" aria-label={en ? "Scan and register local engines" : "扫描与登记本机引擎"}>
        <div className="market-harness-overlay-header">
          <div className="market-harness-overlay-title">
            <Button
              size="small"
              variant="quiet"
              onClick={() => {
                setManageHarness(false);
                retry();
              }}
            >
              {en ? "Back to preview" : "返回安装预览"}
            </Button>
            <h3>{en ? "Scan & register local engines (Harness)" : "扫描与登记本机引擎（Harness）"}</h3>
          </div>
          <span className="market-field-note">
            {en ? "Changes will automatically refresh this preview when you return." : "登记并信任引擎后返回，安装预览会自动刷新。"}
          </span>
        </div>
        <div className="market-harness-overlay-body">
          <HarnessManagerPanel
            active={manageHarness}
            focusRequest={{ seq: manageHarnessSeq, scan: true }}
            onChanged={retry}
          />
        </div>
      </div>
    )}
  </section>;
}

function CommunityReleaseDetails({ release, en, review }: {
  release: NonNullable<MarketPackage["communityPluginRelease"]>; en: boolean; review?: () => void;
}) {
  const status = release.isolationSupport === "enforced" ? (en ? "Enforced" : "已启用")
    : (en ? "Unsupported on this host" : "当前宿主不支持");
  return <section>
    <h4>{en ? "Community publisher" : "社区发布者"}</h4>
    {release.revocationStatus !== "clear" && <p className="market-issue" role="status">
      <MarketReleaseNotice severity={release.revocationStatus} reason={release.revocationReason} fixedVersion={release.fixedVersion} en={en}/>
    </p>}
    <dl className="market-plugin-release">
      <dt>{en ? "Publisher" : "发布者"}</dt><dd>@{release.ownerGithub} · {release.ownerGithubId}</dd>
      <dt>{en ? "Source commit" : "固定源码"}</dt><dd>{release.sourceRepo} · <code>{release.sourceCommit}</code></dd>
      <dt>{en ? "Build evidence" : "构建证明"}</dt><dd>{release.buildMode}</dd>
      <dt>{en ? "SPKI SHA-256" : "发布者 SPKI"}</dt><dd><code>{release.catalogPublisherSpkiSha256}</code></dd>
      {release.localPinnedSpkiSha256 && release.localTrustStatus === "key-rotated" && <>
        <dt>{en ? "Pinned SPKI" : "本机已信任 SPKI"}</dt><dd><code>{release.localPinnedSpkiSha256}</code></dd>
      </>}
      <dt>{en ? "Isolation" : "运行隔离"}</dt><dd>{status}</dd>
      <dt>{en ? "Capabilities" : "能力"}</dt><dd>{release.declaredCapabilities.join(", ")} {release.declaredRuntimeTarget}</dd>
      <dt>{en ? "Egress hosts" : "出站主机"}</dt><dd>{release.egressHosts.join(", ") || (en ? "None" : "无")}</dd>
    </dl>
    {review && <Button size="small" onClick={review}>{release.localTrustStatus === "key-rotated"
      ? (en ? "Review key rotation" : "复核发布者换钥") : (en ? "Review publisher trust" : "复核发布者信任")}</Button>}
  </section>;
}
