import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasIdentityNamePlaceholder, isNativeHarnessAccountId, resolveIdentityNameTemplate, summarizeSecretarySoul } from "@hikoo-core/ai-law-contracts";
import { AvatarBadge, AvatarValuePreview, isAvatarFieldPath, resolveAvatarSrc, shouldRenderAvatarPreview } from "./avatar-badge.js";
import { useUiBridge, useUiLocale } from "./bridge.js";
import { Button, ConfirmDialog } from "./controls.js";
import { formatVortexError } from "./errors.js";
import { DirectoryPickerField } from "./inputs.js";
import { PaperSelect, type PaperSelectOption } from "./paper-select.js";
import { usePaperToast } from "./paper-toast.js";
import { pickReadableLabel, resolveReadableName } from "./readable-label.js";
import { LightDialog } from "./surfaces.js";
import { blocksMarketAdoption, marketPin, marketTypeName } from "./market-model.js";
import { MarketPackageFields } from "./market-package-fields.js";
import { MarketReleaseNotice } from "./market-release-notice.js";
import { MarketOrgChartView, type MarketOrgMemberIdentityMeta } from "./market-org-chart-view.js";
import { permissionModeBadgeLabel } from "./identity-workbench/model.js";
import { nativeHarnessAccountSlotLabel } from "./account-display.js";
import {
  buildNewBindChoiceForRoute, buildQuickModeBindings, clampMarketReasoningEffort, matchMarketModelScore,
  partitionMarketConfirmations, resolveSecretaryIdentityConflictState, sameMarketPin,
  type MarketChange, type MarketFallbackPolicy, type MarketGateway, type MarketGroupTemplateSource, type MarketIdentityHintView,
  type MarketIdentitySelectionPlan, type MarketInstaller, type MarketInstallResult, type MarketLocalReadyIdentityOption,
  type MarketLocalReadyRouteOption, type MarketMergeChoice, type MarketMergeFieldItem, type MarketOptions,
  type MarketPackage, type MarketPin, type MarketPluginRelease, type MarketPreview, type MarketPreviewRequest,
  type MarketRelease, type MarketSecretaryIdentityConflictState, type MarketTarget, type MarketTemplateIdentityBindingChoice,
  type MarketUpgradeItem,
} from "./market-preview-model.js";

const ACTION_LABELS: Record<MarketChange["action"], [string, string]> = { create: ["新建", "Create"], reuse: ["沿用", "Reuse"], replace: ["更新", "Update"] };

const targetKindLabels: Record<string, [string, string]> = {
  identity: ["身份配置", "Identity"], "group-template": ["项目组模板", "Group template"],
  secretary: ["秘书配置", "Secretary"], skill: ["Skill 技能", "Skill"],
  mcp: ["MCP 工具", "MCP tool"], gateway: ["网关配置", "Gateway"], plugin: ["插件", "Plugin"],
};

const FIELD_LABELS: Record<string, [string, string]> = {
  id: ["本地 ID", "Local ID"], name: ["显示名称", "Display name"], avatar: ["头像", "Avatar"],
  description: ["说明", "Description"], bio: ["一句话人设简介", "Short bio"], specVersion: ["规范版本", "Spec version"],
  harness: ["绑定本机引擎", "Bound engine"], model: ["模型", "Model"], reasoningEffort: ["思考档位", "Reasoning effort"],
  accountId: ["绑定官方账号", "Official account"], gateway: ["模型网关", "Model gateway"], tools: ["挂载工具", "Mounted tools"],
  systemPrompt: ["系统提示词", "System prompt"], protocol: ["接入协议", "Protocol"], upstreamUrl: ["接口地址", "Endpoint URL"],
  authMode: ["认证方式", "Auth mode"], authHeader: ["鉴权请求头", "Auth header"], authPrefix: ["鉴权前缀", "Auth prefix"],
  headers: ["自定义请求头", "Custom headers"], defaultModel: ["默认模型", "Default model"], models: ["模型清单", "Models"],
  timeoutMs: ["超时时间", "Timeout"], strategy: ["调度策略", "Strategy"], routes: ["供应商路线", "Provider routes"],
  virtualModels: ["虚拟模型目录", "Virtual models"], failover: ["故障转移策略", "Failover policy"], transport: ["连接方式", "Transport"],
  type: ["类型", "Type"], command: ["启动命令", "Command"], args: ["启动参数", "Arguments"],
  cwd: ["工作目录", "Working directory"], env: ["环境变量", "Environment"], url: ["服务地址", "Service URL"],
  leadMemberId: ["默认负责人", "Default lead"], members: ["成员岗位", "Team roles"], rules: ["默认组规矩", "Default group rules"],
  sharedTools: ["全组共享工具", "Shared tools"], leadDispatchOnly: ["负责人仅调度不写代码", "Lead dispatch-only"],
  allowNonLeadSecretaryContact: ["允许非负责人联系秘书", "Allow non-lead secretary contact"],
  identity: ["绑定身份", "Bound identity"], identityId: ["绑定身份", "Bound identity"],
  identityHint: ["推荐身份配置", "Recommended identity"], fallback: ["降级策略", "Fallback policy"],
  "fallback.mode": ["降级模式", "Fallback mode"], "fallback.maxWaitHours": ["自动降级阈值", "Auto-fallback wait"],
  fallbackIdentities: ["替补身份链", "Fallback identities"], fallbackIdentityHints: ["替补身份推荐配置", "Fallback hints"],
  soul: ["风格与边界", "Style & boundaries"], memory: ["初始记忆", "Initial memory"],
  dispatchOnly: ["仅调度不写代码", "Dispatch-only"], patrolIntervalMinutes: ["巡检间隔（分钟）", "Patrol interval (min)"],
  patrol: ["定时巡检", "Scheduled patrol"], "patrol.enabled": ["开启定时巡检", "Patrol enabled"],
  "patrol.memberId": ["巡检岗位", "Patrol role"], "patrol.intervalMinutes": ["巡检间隔（分钟）", "Patrol interval (min)"],
  idleWatch: ["空转监控", "Idle watch"], "idleWatch.mode": ["空转监控模式", "Idle watch mode"],
  "idleWatch.lanes": ["并行监控泳道", "Idle watch lanes"], recommendedGovernance: ["推荐治理设置", "Recommended governance"],
  "recommendedGovernance.approvalMode": ["建议审批模式", "Approval mode"],
  "recommendedGovernance.permissionMode": ["建议执行权限", "Execution permission"],
  "recommendedGovernance.permissions": ["建议管控权限", "Governance permissions"],
  permissionMode: ["执行权限", "Execution permission"],
  "recommendedGovernance.permissions.groupOperations": ["管理项目组", "Manage groups"],
  "recommendedGovernance.permissions.workspaceAndRepos": ["操作工作区与仓库", "Workspace & repos"],
  "recommendedGovernance.permissions.channelsAndPlugins": ["管理渠道与插件", "Channels & plugins"],
  role: ["岗位职责", "Role duty"], instructions: ["岗位指令", "Role instructions"],
  mode: ["模式", "Mode"], maxWaitHours: ["等待阈值（小时）", "Max wait (hours)"],
  categories: ["分类", "Categories"], tags: ["标签", "Tags"],
};

const ENUM_VALUE_LABELS: Record<string, [string, string]> = {
  auto: ["自动降级", "Auto fallback"], prompt: ["人工确认", "Ask before fallback"],
  "read-only": ["只读", "Read-only"], edits: ["允许编辑", "Edits"], "full-access": ["完全权限", "Full access"],
  manual: ["手动逐条确认", "Manual approval"], "auto-routine": ["常规操作自动放行", "Auto-approve routine"], "auto-all": ["全部自动放行", "Auto-approve all"],
  "api-key": ["API 密钥", "API Key"], subscription: ["账号订阅", "Subscription"], none: ["无需认证", "No auth"],
  stdio: ["本机命令（stdio）", "Local command (stdio)"], http: ["远程服务（HTTP）", "Remote service (HTTP)"], sse: ["远程流（SSE）", "Remote stream (SSE)"],
};

const targetKindName = (kind: string, en = false) => targetKindLabels[kind]?.[en ? 1 : 0] ?? kind;

export function formatMarketFieldLabel(_targetKind: string, rawPath: string, en = false): string {
  const fileMatch = /^files\.(.+?)(?:\.(contentBase64|mode))?$/.exec(rawPath.replace(/^\/+/, ""));
  if (fileMatch) {
    const file = fileMatch[1]!.replace(/\\(.)/g, "$1");
    return fileMatch[2] === "mode" ? (en ? `File mode · ${file}` : `文件权限 · ${file}`) : file === "SKILL.md" ? (en ? "SKILL.md content" : "SKILL.md 正文") : (en ? `File · ${file}` : `文件 · ${file}`);
  }
  const clean = rawPath.replace(/^\/+/, "").replace(/\//g, ".").replace(/\[([^\]]+)\]/g, ".$1");
  const direct = FIELD_LABELS[clean];
  if (direct) return direct[en ? 1 : 0];
  const memberMatch = /^members\.([^.]+)(?:\.(.+))?$/.exec(clean);
  if (memberMatch) {
    const [, memberId, sub] = memberMatch;
    if (!sub) return en ? `Role "${memberId}"` : `岗位「${memberId}」`;
    const subLabel = formatMarketFieldLabel(_targetKind, sub, en);
    return en ? `Role "${memberId}" · ${subLabel}` : `岗位「${memberId}」${subLabel}`;
  }
  const hintMatch = /^(fallbackIdentityHints|identityHint)\.([^.]+)(?:\.(.+))?$/.exec(clean);
  if (hintMatch) {
    const [, root, key, sub] = hintMatch;
    if (root === "identityHint") {
      const subLabel = FIELD_LABELS[key]?.[en ? 1 : 0] ?? key;
      return en ? `Recommended identity · ${subLabel}` : `推荐身份·${subLabel}`;
    }
    const base = en ? `Fallback "${key}" hint` : `替补「${key}」推荐`;
    return sub ? `${base} · ${FIELD_LABELS[sub]?.[en ? 1 : 0] ?? sub}` : base;
  }
  const parts = clean.split(".");
  return parts.length > 1 ? parts.map((p) => FIELD_LABELS[p]?.[en ? 1 : 0] ?? p).join(" · ") : clean;
}

function formatFallbackPolicy(policy: MarketFallbackPolicy | undefined, en: boolean): string | undefined {
  if (!policy?.mode && policy?.maxWaitHours === undefined) return undefined;
  const hrs = policy.maxWaitHours !== undefined && policy.maxWaitHours > 0 ? policy.maxWaitHours : undefined;
  if (policy.mode === "prompt") {
    return hrs ? (en ? `Ask before fallback · after ${hrs}h` : `超 ${hrs}h 提示人工确认降级`) : (en ? "Ask before fallback" : "人工确认降级");
  }
  if (hrs) return en ? `Auto fallback · after ${hrs}h` : `超 ${hrs}h 自动降级`;
  return en ? "Auto fallback" : "自动降级";
}

function formatHintBrief(hint: MarketIdentityHintView | undefined): string | undefined {
  return hint ? ([hint.model, hint.reasoningEffort].filter(Boolean).join(" · ") || hint.harness) : undefined;
}

const PACKAGE_TARGET_KIND: Record<string, string> = {
  identity_template: "identity", group_template: "group-template", secretary_template: "secretary",
  provider_preset: "gateway", skill: "skill", mcp: "mcp",
};
const targetKindForPackageType = (type: string) => PACKAGE_TARGET_KIND[type] ?? "plugin";

function summarizeLocalChanges(changes: readonly MarketChange[], en: boolean): string {
  const created = changes.filter((c) => c.action === "create").length;
  const replaced = changes.filter((c) => c.action === "replace").length;
  const reused = changes.filter((c) => c.action === "reuse").length;
  const parts = en
    ? [created > 0 && `create ${created}`, replaced > 0 && `update ${replaced}`, reused > 0 && `reuse ${reused}`].filter(Boolean)
    : [created > 0 && `新建 ${created} 项`, replaced > 0 && `更新 ${replaced} 项`, reused > 0 && `复用 ${reused} 项`].filter(Boolean);
  return en ? `Local writes: ${parts.join(", ")}` : `本机写入变更：${parts.join("、")}`;
}

function ProseDisclosure({ summary, text }: { summary: string; text?: string }) {
  return text ? <details className="market-inline-disclosure"><summary>{summary}</summary><ReadableTextBlock text={text} /></details> : null;
}

function DlRows({ rows }: { rows: ReadonlyArray<[string, ReactNode] | null | false | "" | undefined> }) {
  return (
    <dl className="market-plugin-release">
      {rows.map((row, idx) => row ? <span key={idx} style={{ display: "contents" }}><dt>{row[0]}</dt><dd>{row[1]}</dd></span> : null)}
    </dl>
  );
}

function ReadableTextBlock({ text }: { text: string }) {
  const blocks = text.trim().split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return (
    <div className="market-readable-prose">
      {blocks.map((block, idx) => {
        const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        if (lines.length > 0 && lines.every((l) => /^[-*•]\s+|^\d+[.)]\s+/.test(l))) {
          return <ul key={idx} className="market-readable-list">{lines.map((line, li) => <li key={li}>{line.replace(/^[-*•]\s+|^\d+[.)]\s+/, "")}</li>)}</ul>;
        }
        if (lines.length === 1 && /^#{1,4}\s+/.test(lines[0])) return <h4 key={idx} className="market-readable-heading">{lines[0].replace(/^#{1,4}\s+/, "")}</h4>;
        return <p key={idx}>{lines.join("\n")}</p>;
      })}
    </div>
  );
}

function renderFieldDiffValue(value: unknown, fieldPath: string, displayName: string | undefined, en: boolean, depth = 0): ReactNode {
  if (shouldRenderAvatarPreview(value, fieldPath)) return <AvatarValuePreview value={value} name={displayName} en={en} />;
  if (value === undefined) return <span className="market-diff-muted">{en ? "Not set (absent)" : "未设置（无此项）"}</span>;
  if (value === null || value === "") return <span className="market-diff-muted">{value === null ? (en ? "Empty (null)" : "空值（null）") : (en ? 'Empty string ("")' : '空字符串（""）')}</span>;
  if (typeof value === "boolean") return <span className="market-diff-text">{value ? (en ? "Enabled" : "已开启") : (en ? "Disabled" : "已关闭")}</span>;
  if (typeof value === "number") return <span className="market-diff-text market-num">{/maxWaitHours/i.test(fieldPath) ? (en ? `${value}h` : `${value} 小时`) : String(value)}</span>;
  if (typeof value === "string") {
    if (fieldPath.endsWith(".mode") && (value === "100644" || value === "100755")) return <span className="market-diff-text">{value === "100755" ? (en ? "Executable (0755)" : "可执行文件 (0755)") : (en ? "Regular file (0644)" : "普通文件 (0644)")}</span>;
    if (/(^|\.)accountId$/.test(fieldPath) && isNativeHarnessAccountId(value)) return <span className="market-diff-text">{nativeHarnessAccountSlotLabel()}</span>;
    const enumHit = ENUM_VALUE_LABELS[value];
    if (enumHit && /(mode|authMode|transport|permission|approval)/i.test(fieldPath)) return <span className="market-diff-text">{enumHit[en ? 1 : 0]}</span>;
    return <span className="market-diff-text">{value}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="market-diff-muted">{en ? "None" : "无"}</span>;
    const simpleItems = value.map((item) => {
      if (typeof item === "string" || typeof item === "number") return String(item);
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.kind === "string" && typeof rec.id === "string") return `${rec.kind.toUpperCase()} · ${rec.id}`;
        if (typeof rec.name === "string") return rec.name;
        if (typeof rec.id === "string") return rec.id;
      }
      return null;
    });
    if (simpleItems.every((s): s is string => s !== null)) {
      return <div className="market-diff-chips">{simpleItems.map((label, i) => <span key={i} className="market-diff-chip">{label}</span>)}</div>;
    }
  }
  if (depth < 2 && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (entries.length > 0 && entries.length <= 8) {
      return (
        <dl className="market-diff-kv">
          {entries.map(([k, v]) => (
            <div key={k} className="market-diff-kv-row"><dt>{formatMarketFieldLabel("", k, en)}</dt><dd>{renderFieldDiffValue(v, `${fieldPath}.${k}`, displayName, en, depth + 1)}</dd></div>
          ))}
        </dl>
      );
    }
  }
  return <pre className="market-diff-code">{JSON.stringify(value, null, 2)}</pre>;
}

function PluginReleaseDetails({ release, en }: { release: MarketPluginRelease; en: boolean }) {
  const action = { install: "安装", upgrade: "升级", reinstall: "重新安装", "downgrade-blocked": "已阻止降级" };
  return <DlRows rows={[
    [en ? "Plugin" : "原生插件", <><code>{release.pluginId}</code> · v{release.version}</>],
    [en ? "Platform" : "目标平台", `${release.target} · ${release.targetCompatible ? (en ? "Compatible" : "兼容") : (en ? "Incompatible" : "不兼容")}`],
    release.action && [en ? "Action" : "本次操作", en ? release.action : action[release.action]],
    release.activeVersion && [en ? "Active version" : "本机活动版本", `v${release.activeVersion} ${release.activeTarget ?? ""}`.trim()],
    release.activeSha256 && [en ? "Active archive SHA-256" : "本机归档校验", <code>{release.activeSha256}</code>],
    [en ? "Archive SHA-256" : "归档校验", <code>{release.archiveSha256}</code>],
    release.publisherFingerprint && [en ? "Publisher fingerprint" : "发布者指纹", <code>{release.publisherFingerprint}</code>],
    [en ? "Signature" : "宿主验签", release.signatureValid ? (en ? "Verified" : "通过") : (en ? "Failed" : "失败")],
  ]} />;
}

function ChangeRow({ change, pkgName, en }: { change: MarketChange; pkgName?: string; en: boolean }) {
  const title = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const avatarLabel = pkgName || change.target.id;
  const dual = change.action === "replace" || change.fields.some((f) => f.before !== undefined);
  return (
    <li className="market-change-item">
      <div className="market-change-head"><span className="market-change-action">{ACTION_LABELS[change.action][en ? 1 : 0]}</span><span>{targetKindName(change.target.kind, en)}</span> <code>{title}</code></div>
      {change.fields.length > 0 && (
        <table className="market-diff">
          <thead><tr><th>{en ? "Field" : "配置项"}</th>{dual && <th>{en ? "Current local" : "本机当前"}</th>}<th>{dual ? (en ? "After update" : "更新后") : (en ? "Value" : "将写入的值")}</th></tr></thead>
          <tbody>{change.fields.map((field) => <tr key={field.path}><th>{formatMarketFieldLabel(change.target.kind, field.path, en)}</th>{dual && <td>{renderFieldDiffValue(field.before, field.path, avatarLabel, en)}</td>}<td>{renderFieldDiffValue(field.after, field.path, avatarLabel, en)}</td></tr>)}</tbody>
        </table>
      )}
    </li>
  );
}

function TargetConfirmCard({ change, pkgName, mode, checked, onConfirm, onKeepExisting, onSaveAsNewCopy, en }: {
  change: MarketChange; pkgName?: string; mode: "overwrite" | "dangling"; checked: boolean;
  onConfirm: () => void; onKeepExisting?: () => void; onSaveAsNewCopy?: () => void; en: boolean;
}) {
  const kindLabel = targetKindName(change.target.kind, en);
  const displayName = pkgName && pkgName !== change.target.id ? `${pkgName}（${change.target.id}）` : change.target.id;
  const friendlyName = pkgName || change.target.id;
  const combos = change.danglingCombinations ?? [];
  const isDangling = mode === "dangling";
  const heading = isDangling
    ? (en ? `Installing “${friendlyName}” will restore tool combinations` : `按原 ID 安装「${friendlyName}」将恢复以下组合引用`)
    : (en ? `Existing ${kindLabel}: ${displayName}` : `本机已有同名${kindLabel}「${displayName}」`);
  const countText = isDangling
    ? (en ? `Affects ${combos.length} combination(s)` : `涉及 ${combos.length} 个组合`)
    : change.fields.length > 0 ? (en ? `${change.fields.length} field(s) differ` : `有 ${change.fields.length} 项配置不同`) : "";
  return (
    <div className="market-overwrite-card" data-dangling-package={isDangling ? change.packageId : undefined}>
      <div className="market-overwrite-head">
        <strong>{heading}</strong>
        {countText && <span className="market-overwrite-count">{countText}</span>}
      </div>
      {isDangling ? (
        <>
          <p className="market-field-note">{en ? "These combinations still reference this missing ID. Confirm below to restore them with the original ID, or install as a new copy to keep them unchanged:" : "这些组合仍引用该缺失 ID；勾选下方确认将自动恢复，另装为新副本则保持原组合缺失："}</p>
          <div className="market-diff-chips" role="list" aria-label={en ? "Affected tool combinations" : "受影响的工具组合"}>
            {combos.map((combo) => <span key={combo.id} role="listitem" className="market-diff-chip" title={combo.id}>{combo.name || <code>{combo.id}</code>}</span>)}
          </div>
        </>
      ) : change.fields.length > 0 && (
        <table className="market-diff">
          <thead><tr><th>{en ? "Field" : "配置项"}</th><th>{en ? "Current local value" : "本机当前"}</th><th>{en ? "After update" : "更新后"}</th></tr></thead>
          <tbody>{change.fields.map((field) => (
            <tr key={field.path}><th>{formatMarketFieldLabel(change.target.kind, field.path, en)}</th><td>{renderFieldDiffValue(field.before, field.path, friendlyName, en)}</td><td>{renderFieldDiffValue(field.after, field.path, friendlyName, en)}</td></tr>
          ))}</tbody>
        </table>
      )}
      <div className="market-overwrite-actions">
        {change.confirmationId && (
          <label className="market-check market-overwrite-confirm">
            <input type="checkbox" checked={checked} onChange={onConfirm} />
            <span>{isDangling
              ? (en ? `Confirm installing as “${change.target.id}” and restoring the ${combos.length} combination(s) above` : `确认按原 ID「${change.target.id}」安装，并恢复上述 ${combos.length} 个组合`)
              : (en ? `Update local "${displayName}" with the new settings above` : `更新本机「${displayName}」为上述新配置`)}</span>
          </label>
        )}
        {(onKeepExisting || (onSaveAsNewCopy && change.suggestedLocalId)) && (
          <div className="market-overwrite-buttons">
            {onKeepExisting && <Button size="small" variant="quiet" onClick={onKeepExisting}>{en ? "Keep existing local config" : "保留本机现有配置（不修改）"}</Button>}
            {onSaveAsNewCopy && change.suggestedLocalId && (
              <Button size="small" variant={isDangling ? undefined : "primary"} onClick={onSaveAsNewCopy}>
                {isDangling ? (en ? `Install as new copy (${change.suggestedLocalId})` : `另装为新副本（${change.suggestedLocalId}）`) : (en ? `Save as new copy (${change.suggestedLocalId})` : `另存为新副本（${change.suggestedLocalId}）`)}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ConflictChoiceCard({ item, conflicts, selectedChoices, onSelectChoice, resolveIdentName, en }: {
  item: MarketUpgradeItem; conflicts: readonly MarketMergeFieldItem[]; selectedChoices: Readonly<Record<string, MarketMergeChoice>> | undefined;
  onSelectChoice: (fieldId: string, choice: MarketMergeChoice) => void; resolveIdentName?: (id: string | undefined) => string | undefined; en: boolean;
}) {
  const targetKind = targetKindForPackageType(item.type);
  const displayName = item.name && item.name !== item.localId ? `${item.name}（${item.localId}）` : item.localId;
  const renderVal = (raw: unknown, fieldPath: string, isSecId: boolean) => {
    if (!isSecId || typeof raw !== "string" || !raw.trim()) return renderFieldDiffValue(raw, fieldPath, displayName, en);
    const id = raw.trim();
    const name = resolveIdentName?.(id) || id;
    return <span className="market-diff-text">{name}{name !== id && <> (<code>{id}</code>)</>}</span>;
  };
  return (
    <div className="market-conflict-card">
      <div className="market-overwrite-head"><strong>{displayName}</strong><span className="market-overwrite-count">{en ? `${conflicts.length} conflict(s) to resolve` : `${conflicts.length} 项字段冲突待选择`}</span></div>
      <div className="market-conflict-fields">
        {conflicts.map((field) => {
          const currentChoice = selectedChoices?.[field.id] ?? field.defaultChoice ?? undefined;
          const label = formatMarketFieldLabel(targetKind, field.path, en);
          const isSecId = item.type === "secretary_template" && field.path === "identity";
          const chosenRaw = currentChoice === "keep-local" ? field.local : currentChoice === "use-upstream" ? field.upstream : undefined;
          const chosenName = typeof chosenRaw === "string" && chosenRaw.trim() ? (resolveIdentName?.(chosenRaw.trim()) || chosenRaw.trim()) : undefined;
          return (
            <div key={field.id} className="market-conflict-field" data-conflict-field={field.id}>
              <div className="market-conflict-field-head">
                <span className="market-conflict-field-label">{label}</span>
                <div className="market-conflict-radios" role="radiogroup" aria-label={label}>
                  {(["keep-local", "use-upstream"] as const).map((choice) => (
                    <label key={choice} className={`market-conflict-radio${currentChoice === choice ? " is-selected" : ""}`}>
                      <input type="radio" name={`market-conflict-${item.packageId}-${field.id}`} checked={currentChoice === choice} onChange={() => onSelectChoice(field.id, choice)} />
                      <span>{choice === "keep-local" ? (en ? "Keep local" : "保留本机") : isSecId ? (en ? "Use selected" : "采纳所选") : (en ? "Use new version" : "采纳新版")}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="market-conflict-compare">
                <div className="market-conflict-col"><span className="market-conflict-col-title">{en ? "Current local" : "本机当前"}</span><div className="market-conflict-col-val">{renderVal(field.local, field.path, isSecId)}</div></div>
                <div className="market-conflict-col"><span className="market-conflict-col-title">{isSecId ? (en ? "Selected" : "本次选定") : (en ? "Market new" : "市场新版")}</span><div className="market-conflict-col-val">{renderVal(field.upstream, field.path, isSecId)}</div></div>
              </div>
              {isSecId && (
                <p className="market-field-note" data-identity-conflict-status={currentChoice ?? "pending"}>
                  {!currentChoice
                    ? (en ? "Decision required before applying — neither identity is applied yet." : "请先在上方选择最终绑定身份，确认前不会生效。")
                    : (en ? `Final bound identity: ${chosenName ?? currentChoice}` : `确认后最终将绑定身份：「${chosenName ?? currentChoice}」`)}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TagRow({ label, items }: { label: string; items: readonly string[] }) {
  if (!items.length) return null;
  return (
    <div className="market-blueprint-tools">
      {label && <span className="market-blueprint-tools-label">{label}</span>}
      {items.map((item, idx) => <span key={`${idx}:${item}`} className="market-blueprint-tool-tag">{item}</span>)}
    </div>
  );
}

interface SeatVisualExtra {
  isLead?: boolean; isPatrol?: boolean; isDynamicName?: boolean;
  permissionMode?: "read-only" | "edits" | "full-access";
  tools?: { kind: string; id: string }[]; instructions?: string;
}
interface UnifiedSeatRow {
  seatKey: string; seatName: string; seatRole?: string; fallbackPolicy?: MarketFallbackPolicy; allOmitted?: boolean;
  effectivePrimary?: string;
  entries: Array<{ key: string; depMarketId?: string; name: string; role: "primary" | "fallback"; hint?: MarketIdentityHintView; upgradeDiff?: string; effectiveChoice?: MarketTemplateIdentityBindingChoice }>;
}

function routeDisplayName(route: Pick<MarketLocalReadyRouteOption, "harnessName" | "supply" | "gatewayName">, en: boolean): string {
  if (route.supply.mode === "gateway") return `${route.harnessName} · ${route.gatewayName ?? route.supply.gatewayId}`;
  if (route.supply.mode === "account") return `${route.harnessName} · ${isNativeHarnessAccountId(route.supply.accountId) ? nativeHarnessAccountSlotLabel() : (en ? "Bound account" : "已绑定订阅号")}`;
  return en ? `${route.harnessName} (Native)` : `${route.harnessName}（原生）`;
}

function findRouteForChoice(routes: readonly MarketLocalReadyRouteOption[], choice: Extract<MarketTemplateIdentityBindingChoice, { mode: "new-bind" }>): MarketLocalReadyRouteOption | undefined {
  const s = choice.supply ?? { mode: "native" as const };
  return routes.find((r) => r.harnessId === choice.harnessId && r.supply.mode === s.mode
    && (s.mode === "gateway" ? r.supply.mode === "gateway" && s.gatewayId === r.supply.gatewayId : s.mode === "account" ? r.supply.mode === "account" && s.accountId === r.supply.accountId : true));
}

export function formatMarketChoiceRouteLabel(choice: Extract<MarketTemplateIdentityBindingChoice, { mode: "new-bind" }>, routes: readonly MarketLocalReadyRouteOption[], gatewaysById: ReadonlyMap<string, Pick<MarketGateway, "id" | "name">> | undefined, en: boolean): string {
  const matched = findRouteForChoice(routes, choice);
  if (matched) return routeDisplayName(matched, en);
  const s = choice.supply ?? { mode: "native" as const };
  return routeDisplayName({ harnessName: routes.find((r) => r.harnessId === choice.harnessId)?.harnessName ?? choice.harnessId, supply: s, gatewayName: s.mode === "gateway" ? gatewaysById?.get(s.gatewayId)?.name : undefined }, en);
}

function formatIdentityChoiceSummary(choice: MarketTemplateIdentityBindingChoice, ident: MarketIdentitySelectionPlan["identities"][number], localById: ReadonlyMap<string, MarketLocalReadyIdentityOption>, routes: readonly MarketLocalReadyRouteOption[], gatewaysById: ReadonlyMap<string, Pick<MarketGateway, "id" | "name">> | undefined, hasFallback: boolean, en: boolean): { tone: "ok" | "working" | "waiting" | "idle"; label: string; note?: string } {
  if (choice.mode === "omit") return { tone: "idle", label: en ? "Omitted" : "不拉取" };
  if (choice.mode === "use-existing") {
    const local = localById.get(choice.localId);
    const rank = ident.rankedLocalIdentities.find((r) => r.localId === choice.localId);
    const localLabel = local?.name || (ident.lockedHistorical?.localId === choice.localId ? ident.name : undefined) || (en ? "Bound local identity" : "已绑定本机身份");
    let note: string | undefined;
    if (rank?.tier === "same-model-diff") {
      const rec = rank.recommendedEffort ?? ident.hint?.reasoningEffort ?? "-";
      note = [
        en ? "Same model" : "同模型",
        !rank.sameEngine && (en ? "diff engine" : "异引擎"),
        !rank.exactEffortMatch && local?.reasoningEffort && (en ? `effort ${local.reasoningEffort} (rec ${rec})` : `思考 ${local.reasoningEffort}（推荐 ${rec}）`),
      ].filter(Boolean).join(" · ");
    } else if (rank?.tier === "other-ready" && local?.model) {
      note = en ? `Substitute · ${local.model}` : `平替 · ${local.model}`;
    } else if (local?.model) {
      note = [local.model, local.reasoningEffort].filter(Boolean).join(" · ");
    }
    return { tone: "ok", label: en ? `Reuse "${localLabel}"` : `复用「${localLabel}」`, note };
  }
  if (choice.mode === "new-bind") {
    const routeText = formatMarketChoiceRouteLabel(choice, routes, gatewaysById, en);
    const modelText = choice.modelChoice?.mode === "explicit" ? choice.modelChoice.model : undefined;
    const recEffort = ident.hint?.reasoningEffort;
    const effortNote = choice.reasoningEffortChoice && recEffort && choice.reasoningEffortChoice.toLowerCase() !== recEffort.toLowerCase()
      ? (en ? `effort ${choice.reasoningEffortChoice} (rec ${recEffort})` : `思考 ${choice.reasoningEffortChoice} · 推荐 ${recEffort}`)
      : choice.reasoningEffortChoice ?? undefined;
    return { tone: "working", label: en ? `New & bind · ${routeText}` : `直绑 ${routeText}`, note: [modelText, effortNote].filter(Boolean).join(" · ") || undefined };
  }
  return {
    tone: "waiting",
    label: hasFallback ? (en ? "Pending (auto-fallback until set up)" : "暂留待配（未配置时自动降级）") : (en ? "Pending setup" : "暂留待配"),
    note: formatHintBrief(ident.hint),
  };
}

function SeatIdentitySection({ title, plan, gateways, staticSeats, seatExtras, options, onChange, interactive, previewReady = true, primaryIdentityConflict, en, resolveToolName, orgChartNode }: {
  title: string; plan?: MarketIdentitySelectionPlan; gateways?: readonly MarketGateway[]; staticSeats?: UnifiedSeatRow[]; seatExtras?: ReadonlyMap<string, SeatVisualExtra>;
  options: MarketOptions; onChange: (next: MarketOptions) => void; interactive: boolean; previewReady?: boolean;
  primaryIdentityConflict?: MarketSecretaryIdentityConflictState | null; en: boolean;
  resolveToolName: (tool: { kind: string; id: string }) => string; orgChartNode?: ReactNode;
}) {
  const [viewMode, setViewMode] = useState<"cards" | "chart">("cards");
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const localById = useMemo(() => new Map((plan?.localReadyIdentities ?? []).map((item) => [item.localId, item])), [plan?.localReadyIdentities]);
  const gatewaysById = useMemo(() => new Map((gateways ?? []).map((gw) => [gw.id, gw])), [gateways]);
  const identByDep = useMemo(() => new Map((plan?.identities ?? []).map((item) => [item.depMarketId, item])), [plan?.identities]);
  const resolveChoice = (depId: string, fallback: MarketTemplateIdentityBindingChoice) => options.identityBindings?.[depId] ?? fallback;
  const setBinding = (depId: string, choice: MarketTemplateIdentityBindingChoice) => onChange({ ...options, identityBindings: { ...options.identityBindings, [depId]: choice } });

  const counts = useMemo(() => {
    if (!plan) return null;
    let ready = 0; let pending = 0; let omitted = 0;
    for (const item of plan.identities) {
      const c = resolveChoice(item.depMarketId, item.effectiveChoice);
      if (c.mode === "use-existing" || c.mode === "new-bind") ready += 1;
      else if (c.mode === "omit") omitted += 1;
      else pending += 1;
    }
    return { ready, pending, omitted };
  }, [plan, options.identityBindings]);

  const activeQuickMode = useMemo<"all" | "local-only" | null>(() => {
    if (!plan || plan.identities.length === 0) return null;
    if (plan.identities.every((i) => resolveChoice(i.depMarketId, i.effectiveChoice).mode !== "omit")) return "all";
    const localOnlyMap = buildQuickModeBindings(plan, "local-only");
    return plan.identities.every((i) => resolveChoice(i.depMarketId, i.effectiveChoice).mode === localOnlyMap[i.depMarketId]?.mode) ? "local-only" : null;
  }, [plan, options.identityBindings]);

  const unifiedSeats: UnifiedSeatRow[] = useMemo(
    () => plan?.seats.length
      ? plan.seats.map((s) => ({ ...s, entries: s.entries.map((e) => ({ ...e, key: `${s.seatKey}:${e.depMarketId}` })) }))
      : staticSeats ?? [],
    [plan?.seats, staticSeats],
  );

  const renderPicker = (ident: MarketIdentitySelectionPlan["identities"][number], activeChoice: MarketTemplateIdentityBindingChoice) => {
    if (!plan) return null;
    const mode = activeChoice.mode === "install-new" ? "pending" : activeChoice.mode;
    const routes = plan.localReadyRoutes;
    const rankedIds = new Set(ident.rankedLocalIdentities.map((r) => r.localId));
    const orderedLocal = [
      ...ident.rankedLocalIdentities.map((rank) => ({ local: localById.get(rank.localId), rank })).filter((x): x is { local: MarketLocalReadyIdentityOption; rank: NonNullable<typeof x.rank> } => Boolean(x.local)),
      ...plan.localReadyIdentities.filter((l) => !rankedIds.has(l.localId)).map((local) => ({ local, rank: undefined })),
    ];
    const localSelectOptions: PaperSelectOption[] = orderedLocal.map(({ local, rank }) => {
      const rec = rank?.recommendedEffort ?? ident.hint?.reasoningEffort ?? "-";
      const tierLabel = rank?.tier === "same-origin" ? (en ? "Same source" : "同来源")
        : rank?.tier === "same-model-exact" ? (en ? "Same model" : "同模型")
          : rank?.tier === "same-model-diff"
            ? (en ? `Same model${rank.sameEngine ? "" : " · diff engine"}${!rank.exactEffortMatch && local.reasoningEffort ? ` · ${local.reasoningEffort} (rec ${rec})` : ""}`
              : `同模型${rank.sameEngine ? "" : " · 异引擎"}${!rank.exactEffortMatch && local.reasoningEffort ? ` · 思考 ${local.reasoningEffort}（推荐 ${rec}）` : ""}`)
            : (en ? "Other ready" : "其他本机可用");
      return { value: local.localId, label: local.name || local.localId, description: [tierLabel, local.harnessId, local.gatewayName, local.model, local.reasoningEffort].filter(Boolean).join(" · ") };
    });
    if (activeChoice.mode === "use-existing" && !localById.has(activeChoice.localId)) localSelectOptions.unshift({ value: activeChoice.localId, label: ident.lockedHistorical?.localId === activeChoice.localId && ident.name ? `${ident.name}${en ? " (not ready)" : "（暂未就绪）"}` : (en ? "Current bound identity (not ready)" : "当前已绑定身份（暂未就绪）") });

    const selectedRoute = mode === "new-bind"
      ? findRouteForChoice(routes, activeChoice as Extract<MarketTemplateIdentityBindingChoice, { mode: "new-bind" }>)
      : (ident.defaultNewBind ? routes.find((r) => r.routeKey === ident.defaultNewBind?.routeKey) : undefined) ?? routes[0];
    const switchMode = (nextMode: "use-existing" | "new-bind" | "pending" | "omit") => {
      if (nextMode === "pending" || nextMode === "omit") { setBinding(ident.depMarketId, { mode: nextMode }); return; }
      if (nextMode === "use-existing") {
        const firstId = activeChoice.mode === "use-existing" ? activeChoice.localId : orderedLocal[0]?.local.localId;
        if (firstId) setBinding(ident.depMarketId, { mode: "use-existing", localId: firstId });
        return;
      }
      if (selectedRoute) {
        const prefModel = ident.defaultNewBind?.routeKey === selectedRoute.routeKey ? ident.defaultNewBind.model : undefined;
        setBinding(ident.depMarketId, buildNewBindChoiceForRoute(selectedRoute, ident.hint, prefModel));
      }
    };

    const newBindChoice = mode === "new-bind" ? activeChoice as Extract<MarketTemplateIdentityBindingChoice, { mode: "new-bind" }> : undefined;
    const currentModelId = newBindChoice?.modelChoice?.mode === "explicit" ? newBindChoice.modelChoice.model : "";
    const sortedModels = selectedRoute ? [...selectedRoute.models].sort((a, b) => matchMarketModelScore(b.id, ident.hint?.model) - matchMarketModelScore(a.id, ident.hint?.model)) : [];
    const modelSelectOptions: PaperSelectOption[] = sortedModels.map((m) => ({
      value: m.id,
      label: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
      description: matchMarketModelScore(m.id, ident.hint?.model) > 0 ? (en ? "Recommended same model" : "模板推荐同款") : undefined,
    }));
    if (currentModelId && !sortedModels.some((m) => m.id === currentModelId)) modelSelectOptions.unshift({ value: currentModelId, label: currentModelId });
    const fallbackRouteLabel = newBindChoice && !selectedRoute ? formatMarketChoiceRouteLabel(newBindChoice, routes, gatewaysById, en) : "";
    const isPreservedAccountRoute = Boolean(newBindChoice && !selectedRoute && newBindChoice.supply?.mode === "account");
    const activeModelObj = selectedRoute?.models.find((m) => m.id === currentModelId);
    const effectiveEfforts = activeModelObj ? activeModelObj.supportedEfforts : selectedRoute?.engineEfforts;
    const effortClamp = clampMarketReasoningEffort(ident.hint?.reasoningEffort, effectiveEfforts);
    const currentEffort = newBindChoice?.reasoningEffortChoice ?? "";
    const routeSelectOptions: PaperSelectOption[] = routes.map((r) => ({
      value: r.routeKey, label: routeDisplayName(r, en),
      description: r.models.length > 0 ? (en ? `${r.models.length} model(s)` : `${r.models.length} 个可选模型`) : undefined,
    }));
    const pickRoute = (vals: string[]) => {
      const nextRoute = routes.find((r) => r.routeKey === vals[0]);
      if (nextRoute) setBinding(ident.depMarketId, buildNewBindChoiceForRoute(nextRoute, ident.hint));
    };

    return (
      <div className="market-binding-picker" data-binding-picker={ident.depMarketId}>
        {ident.usedBySeats.length > 1 && (
          <p className="market-binding-shared-note">{en ? `Shared by ${ident.usedBySeats.length} roles — updates apply across all.` : `共 ${ident.usedBySeats.length} 个岗位共用此身份，更改后同步生效。`}</p>
        )}
        <div className="market-binding-modes" role="radiogroup" aria-label={en ? "Placement mode" : "选择落点方式"}>
          {([
            ["use-existing", en ? "Reuse local" : "复用本机身份", orderedLocal.length === 0],
            ["new-bind", en ? "New & bind engine" : "新建并直绑", routes.length === 0],
            ["pending", en ? "Pending setup" : "暂留待配", false],
            ["omit", en ? "Do not fetch" : "不拉取", false],
          ] as const).map(([m, lbl, empty]) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} disabled={!interactive || (empty && mode !== m)}
              className={`market-binding-mode-btn${mode === m ? " is-active" : ""}`} onClick={() => switchMode(m)}>{lbl}</button>
          ))}
        </div>
        {mode === "use-existing" && (
          <div className="market-binding-body">
            {localSelectOptions.length > 0 ? (
              <PaperSelect size="small" block allowEmpty={false} searchable={localSelectOptions.length >= 6} disabled={!interactive}
                label={en ? "Local identity" : "选择本机身份"} options={localSelectOptions}
                values={activeChoice.mode === "use-existing" ? [activeChoice.localId] : []}
                onChange={(vals) => { if (vals[0]) setBinding(ident.depMarketId, { mode: "use-existing", localId: vals[0] }); }} />
            ) : <p className="market-binding-hint">{en ? "No ready local identities yet." : "本机暂无已就绪身份，可改选「新建并直绑」或「暂留待配」。"}</p>}
          </div>
        )}
        {mode === "new-bind" && (
          <div className="market-binding-body">
            {newBindChoice && routes.length > 0 ? (
              <>
                <div className={selectedRoute ? "market-binding-grid" : undefined}>
                  <PaperSelect size="small" block allowEmpty={false} disabled={!interactive} label={en ? "Engine / Gateway" : "引擎 / 网关路线"}
                    placeholder={selectedRoute ? undefined : isPreservedAccountRoute
                      ? (en ? `Preserved account route "${fallbackRouteLabel}" — pick another to switch` : `当前保留订阅号路线「${fallbackRouteLabel}」，重选即切换`)
                      : (en ? `Previous route "${fallbackRouteLabel}" unavailable — pick another` : `原路线「${fallbackRouteLabel}」当前不可用，请重选`)}
                    options={routeSelectOptions} values={selectedRoute ? [selectedRoute.routeKey] : []} onChange={pickRoute} />
                  {selectedRoute?.canOverrideModel && modelSelectOptions.length > 0 && (
                    <PaperSelect size="small" block allowEmpty={false} searchable={modelSelectOptions.length >= 8} disabled={!interactive}
                      label={en ? "Model" : "模型（可自由选平替）"} options={modelSelectOptions} values={currentModelId ? [currentModelId] : []}
                      onChange={(vals) => { if (vals[0]) setBinding(ident.depMarketId, buildNewBindChoiceForRoute(selectedRoute, ident.hint, vals[0])); }} />
                  )}
                  {selectedRoute && effectiveEfforts && effectiveEfforts.length > 0 && (
                    <PaperSelect size="small" block allowEmpty={false} disabled={!interactive} label={en ? "Reasoning effort" : "思考档位"}
                      options={effectiveEfforts.map((eff) => ({ value: eff, label: eff }))} values={currentEffort ? [currentEffort] : []}
                      onChange={(vals) => { if (vals[0]) setBinding(ident.depMarketId, { ...newBindChoice, reasoningEffortChoice: vals[0] }); }} />
                  )}
                </div>
                <p className="market-binding-hint">
                  {!selectedRoute
                    ? isPreservedAccountRoute
                      ? (en ? `Keeping account route "${fallbackRouteLabel}". Pick a route above to switch, or leave unchanged to preserve.` : `当前沿用订阅号路线「${fallbackRouteLabel}」；不改选将保留原绑定，在上方重选即可切换。`)
                      : (en ? `Previously bound route "${fallbackRouteLabel}" is no longer ready; select an available route above.` : `原直绑路线「${fallbackRouteLabel}」当前不可用，请在上方重选已就绪路线。`)
                    : effectiveEfforts && effectiveEfforts.length === 0
                      ? (en ? "This model does not support reasoning effort; cleared automatically." : "所选模型不支持思考档位，已自动留空。")
                      : effortClamp.clamped && effortClamp.value && currentEffort.toLowerCase() === effortClamp.value.toLowerCase()
                        ? (en ? `Reasoning effort aligned to ${effortClamp.value} (template recommends ${ident.hint?.reasoningEffort}).` : `思考档位已向下对齐为 ${effortClamp.value}（模板推荐 ${ident.hint?.reasoningEffort}）。`)
                        : (en ? "Ready immediately under the selected engine after install." : "装完直接归位在所选引擎名下，即刻就绪（不再待配置）。")}
                </p>
              </>
            ) : <p className="market-binding-hint">{en ? "No ready engine or authorized gateway available." : "本机暂无已就绪引擎或已授权网关，请改选「暂留待配」。"}</p>}
          </div>
        )}
        {mode === "pending" && <p className="market-binding-hint">{en ? "Downloads as pending setup; auto-falls back at runtime if another identity in the chain is ready." : "按模板原推荐落盘为待配置；若同岗位替补链上有已就绪身份，运行期自动降级生效。"}</p>}
        {mode === "omit" && <p className="market-binding-hint">{en ? "Skips downloading this identity and trims it from the chain (next backup promotes to primary)." : "不拉取此身份并从岗位替补链中裁剪（主身份被裁时后位自动递补为主）。"}</p>}
        {plan.isUpgrade && ident.lockedHistorical && <p className="market-binding-shared-note">{en ? "Previous local binding is preserved during upgrade unless you change it here." : "升级默认永久保留你原有的本机引擎、网关与模型设置，不回冲原作者配置。"}</p>}
      </div>
    );
  };

  return (
    <section className="market-section-card market-seats-section" aria-label={title}>
      <div className="market-section-head">
        <div className="market-section-title-group">
          <h3>{title}</h3>
          {counts && (
            <span className="market-counts-inline market-num">
              {en ? `${counts.ready} ready · ${counts.pending} pending${counts.omitted > 0 ? ` · ${counts.omitted} omitted` : ""}`
                : `就绪 ${counts.ready} · 待配 ${counts.pending}${counts.omitted > 0 ? ` · 不拉 ${counts.omitted}` : ""}`}
            </span>
          )}
        </div>
        {orgChartNode && (
          <div className="moc-view-switch" role="tablist" aria-label={en ? "Group preview mode" : "视图切换"}>
            {(["cards", "chart"] as const).map((m) => (
              <button key={m} type="button" role="tab" aria-selected={viewMode === m}
                className={`moc-view-tab${viewMode === m ? " is-active" : ""}`} onClick={() => setViewMode(m)}>
                {m === "cards" ? (en ? "Roles & Chains" : "岗位配置") : (en ? "Org Chart" : "架构图")}
              </button>
            ))}
          </div>
        )}
      </div>

      {plan && plan.identities.length > 0 && interactive && viewMode === "cards" && (
        <div className="market-quick-mode-bar" role="group" aria-label={en ? "Quick identity selection" : "快捷拉取方式"}>
          {([["all", en ? "Fetch all (keep fallback chain)" : "全部拉取（保留降级链）"], ["local-only", en ? "Only local ready" : "仅拉取本机已有"]] as const).map(([m, label]) => (
            <button key={m} type="button" className="market-quick-pill" data-quick-mode={m} aria-pressed={activeQuickMode === m} disabled={!previewReady}
              onClick={() => onChange({ ...options, identityBindings: buildQuickModeBindings(plan, m) })}>{label}</button>
          ))}
        </div>
      )}

      {orgChartNode && viewMode === "chart" ? <div className="market-org-wrap">{orgChartNode}</div> : unifiedSeats.length > 0 ? (
        <div className="market-seat-grid">
          {unifiedSeats.map((seat) => {
            const extra = seatExtras?.get(seat.seatKey);
            const policyText = formatFallbackPolicy(seat.fallbackPolicy, en);
            const hasFallback = seat.entries.length > 1;
            const visibleEntries = seat.entries.map((entry) => {
              const ident = entry.depMarketId ? identByDep.get(entry.depMarketId) : undefined;
              const activeChoice = entry.depMarketId && (ident?.effectiveChoice || entry.effectiveChoice)
                ? resolveChoice(entry.depMarketId, (ident?.effectiveChoice ?? entry.effectiveChoice)!) : undefined;
              return { entry, ident, activeChoice };
            });
            const nonOmitted = visibleEntries.filter((x) => x.activeChoice?.mode !== "omit");
            const seatAllOmitted = Boolean(plan && (seat.allOmitted || (visibleEntries.length > 0 && nonOmitted.length === 0)));
            const promotedEntry = visibleEntries[0]?.activeChoice?.mode === "omit" ? nonOmitted[0]?.entry : undefined;
            const effectivePrimaryDepId = seat.effectivePrimary ?? promotedEntry?.depMarketId ?? nonOmitted[0]?.entry.depMarketId;

            return (
              <article key={seat.seatKey} className={`market-seat-card${seatAllOmitted ? " is-error" : ""}`} data-seat-key={seat.seatKey}>
                <div className="market-seat-head">
                  <div className="market-seat-title-row">
                    <strong>{seat.seatName}</strong>
                    {extra?.isLead && <span className="market-chip is-accent">{en ? "Lead" : "负责人"}</span>}
                    {extra?.isPatrol && <span className="market-chip is-ok">{en ? "Patrol" : "巡检"}</span>}
                    {extra?.permissionMode && (
                      <span className={`market-chip${extra.permissionMode === "full-access" ? " is-waiting" : extra.permissionMode === "edits" ? " is-accent" : ""}`} data-seat-permission={extra.permissionMode}>
                        {permissionModeBadgeLabel(extra.permissionMode)}
                      </span>
                    )}
                    {extra?.isDynamicName && <span className="market-chip">{en ? "Dynamic name" : "称谓联动"}</span>}
                    {policyText && <span className="market-chip">{policyText}</span>}
                  </div>
                  {seat.seatRole && <p className="market-seat-role">{seat.seatRole}</p>}
                </div>

                {visibleEntries.length > 0 && (
                  <ol className="market-chain-list" aria-label={en ? "Fallback identity chain" : "身份替补链"}>
                    {visibleEntries.map(({ entry, ident, activeChoice }, idx) => {
                      const isExpanded = expandedKey === entry.key;
                      const isIncluded = activeChoice?.mode !== "omit";
                      const isPromoted = promotedEntry?.key === entry.key;
                      const conflict = primaryIdentityConflict && entry.depMarketId === effectivePrimaryDepId ? primaryIdentityConflict : null;
                      const displayChoice: MarketTemplateIdentityBindingChoice | undefined =
                        conflict?.choice === "keep-local" && conflict.localId ? { mode: "use-existing", localId: conflict.localId } : activeChoice;
                      const localLbl = conflict ? (localById.get(conflict.localId)?.name || conflict.localId) : "";
                      const upLbl = conflict ? (localById.get(conflict.upstreamId)?.name || conflict.upstreamId) : "";
                      const summary = conflict && !conflict.choice
                        ? { tone: "waiting" as const, label: en ? "Decision required" : "待确认落点", note: localLbl && upLbl ? (en ? `Local "${localLbl}" vs selected "${upLbl}" — choose above` : `本机「${localLbl}」与所选「${upLbl}」不同，请在上方确认`) : (en ? "Confirm identity choice above" : "请在上方确认最终绑定身份") }
                        : conflict?.choice === "keep-local" && localLbl
                          ? { tone: "ok" as const, label: en ? `Keep local "${localLbl}"` : `保留本机「${localLbl}」`, note: localById.get(conflict.localId)?.model }
                          : ident && displayChoice && plan ? formatIdentityChoiceSummary(displayChoice, ident, localById, plan.localReadyRoutes, gatewaysById, hasFallback, en) : null;
                      const roleTag = entry.role === "primary" ? (en ? "Primary" : "主") : (en ? `Backup ${idx}` : `替补 ${idx}`);
                      const diffTag = plan?.isUpgrade && entry.upgradeDiff && entry.upgradeDiff !== "unchanged"
                        ? entry.upgradeDiff === "new" ? { tone: "working", text: en ? "New" : "新版新增" }
                          : entry.upgradeDiff === "updated" ? { tone: "info", text: en ? "Updated" : "新版更新" }
                            : { tone: "idle", text: en ? "Previously omitted" : "上次已剔除" }
                        : null;
                      return (
                        <li key={entry.key} className={`market-chain-item${!isIncluded ? " is-omitted" : ""}`} data-dep-id={entry.depMarketId}>
                          <div className="market-chain-row">
                            <div className="market-chain-main">
                              {interactive && ident && entry.depMarketId && (
                                <input type="checkbox" className="market-chain-check" checked={isIncluded} aria-label={en ? `Include ${entry.name}` : `拉取 ${entry.name}`}
                                  onChange={(e) => {
                                    const best = e.target.checked ? ident.rankedLocalIdentities.find((r) => r.tier === "same-origin" || r.tier === "same-model-exact") : undefined;
                                    setBinding(entry.depMarketId!, !e.target.checked ? { mode: "omit" } : best ? { mode: "use-existing", localId: best.localId } : { mode: "pending" });
                                  }} />
                              )}
                              <span className={`market-role-badge${entry.role === "primary" || isPromoted ? " is-primary" : ""}`}>{isPromoted ? (en ? "Promoted" : "递补为主") : roleTag}</span>
                              <span className="market-chain-name">{entry.name}</span>
                              {diffTag && <span className={`market-diff-tag is-${diffTag.tone}`}>{diffTag.text}</span>}
                            </div>
                            <div className="market-chain-status">
                              {summary
                                ? <><span className={`market-status-pill is-${summary.tone}`}>{summary.label}</span>{summary.note && <span className="market-chain-note">{summary.note}</span>}</>
                                : formatHintBrief(entry.hint) ? <span className="market-chain-note">{formatHintBrief(entry.hint)}</span> : null}
                              {interactive && ident && (
                                <button type="button" className="market-chain-edit-btn" aria-expanded={isExpanded} onClick={() => setExpandedKey(isExpanded ? null : entry.key)}>
                                  {isExpanded ? (en ? "Done" : "收起") : (en ? "Change" : "更改落点")}
                                </button>
                              )}
                            </div>
                          </div>
                          {isExpanded && ident && displayChoice && renderPicker(ident, displayChoice)}
                        </li>
                      );
                    })}
                  </ol>
                )}

                {promotedEntry && <p className="market-seat-notice">{en ? `Primary omitted — "${promotedEntry.name}" will be promoted to primary.` : `已取消原主身份，落盘时由「${promotedEntry.name}」递补为主身份。`}</p>}
                {seatAllOmitted && <p className="market-seat-notice is-error" role="alert">{en ? "Keep at least 1 identity for this role." : "该岗位至少需保留 1 个身份。"}</p>}
                {extra?.tools && extra.tools.length > 0 && <TagRow label={en ? "Tools: " : "配备工具："} items={extra.tools.map(resolveToolName)} />}
                <ProseDisclosure summary={en ? "Role instructions" : "查看岗位指令"} text={extra?.instructions} />
              </article>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

function collectInstalledCopies(pkg?: MarketPackage, changes?: readonly MarketChange[], keptIds?: readonly string[]) {
  if (!pkg) return [];
  const out: Array<{ target: MarketTarget; version: string; uninstallable: boolean }> = []; const seen = new Set<string>();
  const push = (kind: string, id: string, version: string, uninstallable = true) => {
    const key = `${kind}:${id}`;
    if (!id || seen.has(key)) return;
    seen.add(key);
    out.push({ target: { kind, id }, version, uninstallable });
  };
  for (const row of pkg.identityInstances ?? []) push("identity", row.localId, row.base.version, true);
  for (const row of pkg.skillInstances ?? []) push("skill", row.localId, row.base.version, true);
  for (const row of pkg.mcpInstances ?? []) push("mcp", row.localId, row.base.version, true);
  for (const row of pkg.templateInstances ?? []) { const kind = PACKAGE_TARGET_KIND[row.resourceType]; if (kind) push(kind, row.localId, row.base.version, true); }
  if (pkg.type === "provider_preset" && changes?.length && !keptIds?.includes(pkg.id)) {
    for (const c of changes) if (c.packageId === pkg.id && c.target.kind === "gateway" && c.action === "reuse") push("gateway", c.target.id, pkg.version, false);
  }
  if (pkg.pluginRelease?.activeVersion && pkg.pluginRelease.pluginId) {
    push("plugin", pkg.pluginRelease.pluginId, pkg.pluginRelease.activeVersion, pkg.pluginRelease.pluginId !== "hikoo.market");
  }
  return out;
}

export function prunePackageChoices(choices: MarketOptions["choices"], packageIds: readonly string[], fieldId?: string): MarketOptions["choices"] {
  if (!choices || packageIds.length === 0) return choices;
  let mutated = false;
  const next = { ...choices };
  for (const pkgId of packageIds) {
    if (!(pkgId in next)) continue;
    if (!fieldId) { delete next[pkgId]; mutated = true; continue; }
    if (!Object.hasOwn(next[pkgId]!, fieldId)) continue;
    const rest = { ...next[pkgId] };
    delete rest[fieldId];
    if (Object.keys(rest).length > 0) next[pkgId] = rest; else delete next[pkgId];
    mutated = true;
  }
  return !mutated ? choices : Object.keys(next).length > 0 ? next : undefined;
}

function formatMarketIssueMessage(issue: { code: string; message: string }, en: boolean): string {
  switch (issue.code) {
    case "COMMUNITY_TRUST_REQUIRED": return en ? "Confirm publisher trust above before installing this community plugin." : "请先在上方点击「复核发布者信任」确认该社区发布者身份，再继续下载安装。";
    case "COMMUNITY_SANDBOX_UNSUPPORTED": return en ? "This host does not support sandbox isolation required by this community plugin." : "当前运行环境不支持该社区插件所需的隔离沙箱，无法安装。";
    case "MARKET_COPY_REQUIRED": return en ? "Multiple local copies exist. Enter a new local ID or choose an existing copy above." : "本机已有多个同源副本，请在上方选择要操作的副本或输入新的本机 ID。";
    case "LOCAL_ID_BROWSER_PROFILE_EXISTS": return en ? "That local ID already has an isolated browser profile from another identity. Choose a new local ID." : "该本机 ID 已有其他身份遗留的独立浏览器资料，请改用新的本机 ID。";
    case "SEAT_IDENTITY_REQUIRED": return issue.message || (en ? "Each role must keep at least 1 identity." : "每个岗位至少需保留 1 个身份。");
    case "TOOL_DANGLING_COMBINATIONS": return en ? "This local ID would restore missing references in tool combinations. Refresh preview to confirm or install as a new copy." : "该本机 ID 会恢复工具组合中的缺失引用，请点击「重新预览」核对受影响组合并确认，或另装为新副本。";
    default: return issue.message;
  }
}

const formatReviewLabel = (kind: string | undefined, en: boolean) =>
  kind === "tools" ? (en ? "Executable tool / plugin" : "可执行工具 / 插件") : kind === "auth" ? (en ? "Credentials & auth" : "凭据与认证") : (en ? "Security confirmation" : "安全确认");
const formatPublisherTrustStatus = (status: string | undefined, en: boolean) =>
  status === "trusted" ? (en ? "Trusted" : "已信任") : status === "key-rotated" ? (en ? "Key rotated" : "已换钥") : status === "untrusted" || status === "pending" ? (en ? "Pending trust" : "待确认信任") : undefined;

export interface MarketPackageControls<P extends MarketPackage> { pkg: P; options: MarketOptions; current: boolean; edit: (options: MarketOptions) => void }
export interface MarketInstalledCopy { target: MarketTarget; version: string }

interface Props<P extends MarketPackage> {
  pin: MarketPin; versions: readonly MarketRelease[]; expectedDigest?: string; fallbackName?: string;
  installer: MarketInstaller<P> | null; onSelect: (pin: MarketPin) => void; active: boolean;
  onCancel: () => void; onInstalled: (result: Extract<MarketInstallResult<P>, { ok: true }>) => void | Promise<void>;
  onBusy: (busy: boolean) => void; onDirtyChange?: (dirty: boolean) => void;
  renderTargetOverview?: (pkg: P) => ReactNode;
  renderInstalledActions?: (copy: MarketInstalledCopy, ctx: MarketPackageControls<P> & { totalCopies: number }) => ReactNode;
  renderInstalledFooter?: (ctx: MarketPackageControls<P>) => ReactNode;
  renderPackageControls?: (props: MarketPackageControls<P>) => ReactNode;
  renderResultActions?: (pkg: P) => ReactNode;
  renderUpgradeDiff?: (ctx: { preview: MarketPreview<P>; options: MarketOptions; onSelectChoice: (pkgId: string, fieldId: string, choice: MarketMergeChoice) => void; secIdentityConflict: MarketSecretaryIdentityConflictState | null; onlySecIdentityConflict: boolean; resolveIdentName: (id: string | undefined) => string | undefined; renderFieldValue: (value: unknown, fieldPath: string, displayName: string | undefined, en: boolean) => ReactNode; en: boolean }) => ReactNode;
  onViewLocal?: (target: MarketTarget, pkg?: P) => void;
  onUninstallLocal?: (target: MarketTarget, options?: { removeBrowsers?: boolean }) => Promise<void>;
  getPluginState?: (pluginId: string) => { enabled?: boolean; source?: "installed" | "bundled" | "available"; loadError?: string } | undefined;
  onTogglePluginEnabled?: (pluginId: string, enabled: boolean) => Promise<void>;
  onManageInstalled?: (itemId?: string, tab?: "installed" | "market") => void;
  formatError?: (error: unknown) => string; refreshKey?: number;
}

export function MarketInstallPanel<P extends MarketPackage>({
  pin, versions, expectedDigest, fallbackName, installer, onSelect, active, onCancel, onInstalled, onBusy, onDirtyChange,
  renderTargetOverview, renderInstalledActions, renderInstalledFooter, renderPackageControls, renderResultActions, renderUpgradeDiff,
  onViewLocal, onUninstallLocal, getPluginState, onTogglePluginEnabled, onManageInstalled, formatError = formatVortexError, refreshKey = 0,
}: Props<P>) {
  const en = useUiLocale().startsWith("en");
  const bridge = useUiBridge();
  const toast = usePaperToast();
  const [options, setOptions] = useState<MarketOptions>({});
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ request: MarketPreviewRequest; attempt: number; refreshKey: number; preview: MarketPreview<P> }>();
  const [error, setError] = useState(""); const [actionFailed, setActionFailed] = useState(false); const [saving, setSaving] = useState(false);
  const [installed, setInstalled] = useState<Extract<MarketInstallResult<P>, { ok: true }>>();
  const [restoredCombinations, setRestoredCombinations] = useState<Array<{ id: string; name: string }>>([]);
  const [readbackError, setReadbackError] = useState(""); const [readingBack, setReadingBack] = useState(false);
  const [confirmUninstall, setConfirmUninstall] = useState<MarketTarget | null>(null); const [removeBrowsers, setRemoveBrowsers] = useState(false); const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);
  const [togglingPluginId, setTogglingPluginId] = useState<string | null>(null);
  const [reinstallExpanded, setReinstallExpanded] = useState(false); const [securityConfirmOpen, setSecurityConfirmOpen] = useState(false);
  const savingRef = useRef(false); const wasActiveRef = useRef(active);
  const request = useMemo<MarketPreviewRequest>(() => Object.keys(options).length ? { ...pin, options } : { ...pin }, [pin, options, active, installer, expectedDigest]);
  const preview = reply && sameMarketPin(reply.request, pin) ? reply.preview : undefined;
  const heroTitle = pickReadableLabel([preview?.target.name, fallbackName], en ? "Unnamed resource" : "未命名资源");
  const current = reply?.request === request && reply.attempt === attempt && reply.refreshKey === refreshKey;
  const stalePreviewOnError = Boolean(error && preview && !current);
  const pinnedRelease = versions.find((release) => sameMarketPin(marketPin(release), pin));
  const readOnly = blocksMarketAdoption(pinnedRelease?.revocation?.severity) || blocksMarketAdoption(preview?.target.communityPluginRelease?.revocationStatus);
  const choices = versions.filter((release) => release.id === pin.id && !blocksMarketAdoption(release.revocation?.severity) && !(release === pinnedRelease && readOnly));
  const selectedIndex = choices.findIndex((release) => release === pinnedRelease);

  const versionOptionLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of choices) counts.set(r.version, (counts.get(r.version) ?? 0) + 1);
    return choices.map((r) => (counts.get(r.version) ?? 0) > 1 ? `v${r.version} · ${r.commit_sha.slice(0, 7)}` : `v${r.version}`);
  }, [choices]);

  useEffect(() => {
    const wasActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (!wasActive && active && installed && !readingBack) {
      setInstalled(undefined); setRestoredCombinations([]); setReadbackError(""); setReinstallExpanded(false); setSecurityConfirmOpen(false);
      setAttempt((value) => value + 1);
    }
  }, [active, installed, readingBack]);

  const assertPreviewMatchesPin = (next: MarketPreview<P>) => {
    if (!sameMarketPin(next.pin, pin) || !sameMarketPin(next.target, pin) || !next.previewId ||
      (expectedDigest !== undefined && next.target.content_sha256 !== expectedDigest)) {
      throw Error(en ? "Preview does not match the selected release." : "预览返回的资源 ID、版本或提交与所选快照不符。");
    }
  };

  useEffect(() => {
    if (!active || !installer || installed) return;
    let live = true;
    setError(""); setActionFailed(false);
    const timeout = window.setTimeout(() => {
      void installer.preview(request).then((next) => {
        if (!live) return;
        assertPreviewMatchesPin(next);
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
        const remaining = keepExisting.filter((id) => !changedLocalIdPkgs.has(id));
        keepExisting = remaining.length > 0 ? remaining : undefined;
      }
      let nextChoices = prunePackageChoices(next.choices, [...changedLocalIdPkgs]);
      if (next.identityBindings !== previous.identityBindings) nextChoices = prunePackageChoices(nextChoices, [pin.id], "identity");
      return { ...next, keepExisting, ...(changedLocalIdPkgs.has(pin.id) ? { identityBindings: undefined } : {}), choices: nextChoices, confirmations: [] };
    });
  }

  const confirmOverwrite = (id: string) => { clearErrors(); setOptions((prev) => { const s = new Set(prev.confirmations); if (s.has(id)) s.delete(id); else s.add(id); return { ...prev, confirmations: [...s] }; }); };
  const setConflictChoice = (pkgId: string, fieldId: string, choice: MarketMergeChoice) => { clearErrors(); setOptions((prev) => ({ ...prev, choices: { ...prev.choices, [pkgId]: { ...prev.choices?.[pkgId], [fieldId]: choice } }, confirmations: [] })); };
  const updateKept = (pkgId: string, keep: boolean, nextLocalId?: string) => {
    clearErrors();
    setOptions((prev) => {
      const kept = keep ? [...new Set([...(prev.keepExisting ?? []), pkgId])] : (prev.keepExisting ?? []).filter((id) => id !== pkgId);
      return {
        ...prev, keepExisting: kept.length ? kept : undefined,
        ...(nextLocalId ? { localIds: { ...prev.localIds, [pkgId]: nextLocalId } } : {}),
        choices: prunePackageChoices(prev.choices, [pkgId]), confirmations: [],
      };
    });
  };

  async function readBack(result: Extract<MarketInstallResult<P>, { ok: true }>) {
    setReadbackError(""); setReadingBack(true);
    try { await onInstalled(result); } catch (failure) { setReadbackError(formatError(failure)); }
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
        if (dep.id !== preview.target.id && dep.type === "identity_template" && dep.identitySource?.avatar && resolveAvatarSrc(dep.identitySource.avatar)) return dep.identitySource.avatar;
      }
    }
    return undefined;
  }, [preview]);

  const installedCopies = useMemo(() => collectInstalledCopies(preview?.target, preview?.changes, options.keepExisting), [preview?.target, preview?.changes, options.keepExisting]);
  const conflictEntries = useMemo(() => (preview?.upgrades ?? []).map((item) => ({ item, conflicts: item.fields.filter((f) => f.kind === "conflict") })).filter((e) => e.conflicts.length > 0), [preview?.upgrades]);
  const secIdentityConflict = useMemo(() => resolveSecretaryIdentityConflictState(preview, options), [preview, options]);
  const onlySecIdentityConflict = Boolean(secIdentityConflict && conflictEntries.length === 1 && conflictEntries[0].conflicts.length === 1);
  const hasPendingUpgrade = Boolean(preview?.upgrades?.some((u) => u.status === "fast-forward" || u.status === "three-way" || u.status === "conflicts" || u.fields.some((f) => f.kind === "conflict")));
  const hasMergeUpgrade = Boolean(preview?.upgrades?.some((u) => u.status === "three-way" || u.status === "conflicts" || u.fields.some((f) => f.kind !== "upstream")));
  const hasWriteChanges = Boolean(preview?.changes.some((c) => c.action !== "reuse"));
  const { danglingChanges, unconfirmedDanglingChanges, unconfirmedSecurityReviews } = useMemo(() => partitionMarketConfirmations(preview?.reviews ?? [], preview?.changes ?? []), [preview?.reviews, preview?.changes]);
  const unconfirmedOverwrites = useMemo(() => (preview?.changes ?? []).filter((c) => c.collision === true || (c.action === "replace" && !c.confirmed)), [preview?.changes]);
  const unresolvedConflict = useMemo(() => conflictEntries.some(({ item, conflicts }) => conflicts.some((f) => !(options.choices?.[item.packageId]?.[f.id] ?? f.defaultChoice))), [conflictEntries, options.choices]);
  const userModifiedOptions = useMemo(() => Object.values(options).some((v) => Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : v !== undefined && v !== ""), [options]);
  const panelDirty = userModifiedOptions || Boolean(installed);
  useEffect(() => { onDirtyChange?.(panelDirty); }, [onDirtyChange, panelDirty]);
  useEffect(() => () => { onDirtyChange?.(false); }, [onDirtyChange]);

  const hasCopyRequiredIssue = Boolean(preview?.issues.some((issue) => issue.code === "MARKET_COPY_REQUIRED"));
  const suppressMultiCopyBlock = Boolean(hasCopyRequiredIssue && installedCopies.length > 0 && !userModifiedOptions && !reinstallExpanded);
  const blockingIssues = useMemo(() => (preview?.issues ?? []).filter((issue) => !(suppressMultiCopyBlock && issue.code === "MARKET_COPY_REQUIRED")), [preview?.issues, suppressMultiCopyBlock]);
  const alreadyInstalledUpToDate = Boolean(
    preview && installedCopies.length > 0 && !hasPendingUpgrade && !hasWriteChanges &&
    (unconfirmedSecurityReviews.length === 0 || suppressMultiCopyBlock) && blockingIssues.length === 0 && !userModifiedOptions,
  );
  const showSetupForm = !alreadyInstalledUpToDate || reinstallExpanded;
  const pushActionError = (message: string) => { setActionFailed(true); toast.push({ id: "market-install-action-error", tone: "error", text: message }); };

  async function runBusyAction(
    work: () => Promise<void>,
    opts?: { setBusy?: (busy: boolean) => void; onError?: (failure: unknown) => void; clearFailed?: boolean },
  ) {
    if (savingRef.current) return;
    savingRef.current = true;
    if (opts?.clearFailed !== false) setActionFailed(false);
    (opts?.setBusy ?? setSaving)(true);
    onBusy(true);
    try { await work(); } catch (failure) {
      if (opts?.onError) opts.onError(failure);
      else pushActionError(formatError(failure));
    } finally {
      savingRef.current = false;
      (opts?.setBusy ?? setSaving)(false);
      onBusy(false);
    }
  }

  const runTogglePluginEnabled = (pluginId: string, nextEnabled: boolean) =>
    onTogglePluginEnabled && runBusyAction(async () => {
      await onTogglePluginEnabled(pluginId, nextEnabled);
      const label = preview?.target.name || heroTitle;
      toast.push({ id: "market-toggle-plugin-ok", tone: "ok", text: nextEnabled ? (en ? `Enabled “${label}”.` : `已启用「${label}」。`) : (en ? `Disabled “${label}”.` : `已停用「${label}」。`) });
      setAttempt((value) => value + 1);
    }, { setBusy: (busy) => setTogglingPluginId(busy ? pluginId : null) });

  const runUninstall = (target: MarketTarget) => onUninstallLocal && runBusyAction(async () => {
    const removedBrowser = target.kind === "identity" && removeBrowsers;
    await onUninstallLocal(target, target.kind === "identity" ? { removeBrowsers } : undefined);
    setConfirmUninstall(null); setRemoveBrowsers(false); setReinstallExpanded(false);
    const label = target.kind === "plugin" ? heroTitle : target.id;
    const tail = en ? " Other local user data and settings were preserved." : "，其余本地用户数据与配置已保留。";
    const text = target.kind === "plugin"
      ? (en ? `Uninstalled “${label}”. Your local user data and settings were preserved.` : `已卸载「${label}」，本地用户数据与配置已保留。`)
      : removedBrowser
        ? (en ? `Uninstalled “${label}” and deleted its isolated browser profile.${tail}` : `已卸载「${label}」并删除其独立浏览器资料${tail}`)
        : (en ? `Uninstalled “${label}” and its own configuration.${tail}` : `已卸载「${label}」及其专属配置${tail}`);
    toast.push({ id: "market-uninstall-ok", tone: "ok", text });
    setOptions({}); setAttempt((value) => value + 1);
  }, {
    setBusy: (busy) => setUninstallingKey(busy ? `${target.kind}:${target.id}` : null),
    onError: (failure) => {
      setConfirmUninstall(null); setRemoveBrowsers(false);
      const code = (failure as { details?: { code?: string } } | null)?.details?.code;
      if (renderInstalledFooter && (code === "TOOL_IN_USE" || code === "GROUP_IDENTITY_IN_USE")) setActionFailed(true);
      else pushActionError(formatError(failure));
    },
  });

  const invalidRelease = preview?.packages.some((p) => (p.type === "channel" || p.type === "harness_adapter")
    && (!p.pluginRelease?.signatureValid || !p.pluginRelease.targetCompatible || p.pluginRelease.action === "downgrade-blocked"));
  const needsSecurityModal = Boolean(preview && unconfirmedSecurityReviews.length > 0 && preview.issues.length === 0 && unconfirmedOverwrites.length === 0 && unconfirmedDanglingChanges.length === 0 && !unresolvedConflict);
  const canSubmit = Boolean(active && current && preview && (preview.ready || needsSecurityModal) && !unresolvedConflict && !readOnly && !invalidRelease && !error && !actionFailed && !installed && !saving);

  const trustPublisher = (pkg: P) =>
    bridge && active && current && !readOnly && pkg.communityPluginRelease?.trustIntent && runBusyAction(async () => {
      if (await bridge.invoke<boolean>("market.community.trust", { id: pkg.id, version: pkg.version, commit: pkg.commit })) {
        setOptions((previous) => ({ ...previous, confirmations: [] }));
        setAttempt((previous) => previous + 1);
      }
    });

  const executeInstall = (confirmReviewIds?: readonly string[]) => installer && preview && runBusyAction(async () => {
    let installRequest: MarketPreviewRequest = request;
    let effectivePreview: MarketPreview<P> = preview;
    if (confirmReviewIds?.length) {
      const nextOptions: MarketOptions = { ...options, confirmations: [...new Set([...(options.confirmations ?? []), ...confirmReviewIds])] };
      installRequest = { ...pin, options: nextOptions };
      const confirmedPreview = await installer.preview(installRequest);
      assertPreviewMatchesPin(confirmedPreview);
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
      const restored = effectivePreview.changes.filter((c) => c.action === "create").flatMap((c) => c.danglingCombinations ?? []);
      setSecurityConfirmOpen(false); setRestoredCombinations([...new Map(restored.map((c) => [c.id, c])).values()]); setInstalled(result); setOptions({});
      await readBack(result);
    } else {
      setSecurityConfirmOpen(false);
      const { code, message, packageId } = result.error; pushActionError(formatError({ code, message, details: { code, ...(packageId ? { packageId } : {}) } }));
    }
  }, { clearFailed: false, onError: (failure) => { setSecurityConfirmOpen(false); pushActionError(formatError(failure)); } });

  function handlePrimaryInstallClick() {
    if (!canSubmit || !preview) return;
    if (needsSecurityModal) { setSecurityConfirmOpen(true); return; }
    void executeInstall();
  }

  const renderManageInstalledBtn = (itemId?: string) => onManageInstalled ? (
    <Button size="small" variant="quiet" data-action="market-goto-installed" disabled={saving} onClick={() => onManageInstalled(itemId)}>
      {en ? "Plugins & Market → Installed ↗" : "前往插件与市场 → 已安装"}
    </Button>
  ) : null;

  if (installed) {
    const needsLocalConfigHint = installed.packages.some((p) => p.type === "identity_template" || p.type === "group_template" || p.type === "secretary_template" || p.type === "provider_preset");
    return (
      <section className="market-inspector" aria-label={en ? "Install result" : "安装结果"}>
        <h2>{en ? "Installed " : installed.target.commit === "local" ? "已安装 " : "已下载并安装 "}{installed.target.name}</h2>
        <p>{en ? `Installed ${installed.packages.length} item(s).` : `已安装 ${installed.packages.length} 项资源。`}</p>
        {restoredCombinations.length > 0 && (
          <div className="market-field-note market-diff-chips" role="status">
            <span className="market-chip is-ok">{en ? `Restored ${restoredCombinations.length} combination(s)` : `已恢复 ${restoredCombinations.length} 个组合引用`}</span>
            {restoredCombinations.map((combo) => <span key={combo.id} className="market-diff-chip" title={combo.id}>{combo.name || <code>{combo.id}</code>}</span>)}
          </div>
        )}
        {needsLocalConfigHint && <p className="market-field-note">{en ? "Directly bound identities are ready now; any pending items can be configured in their local page." : "已直绑的身份即刻就绪；如有待配置项，可前往对应本机页面随时补齐。"}</p>}
        <ul className="market-installed-result-list">
          {installed.packages.map((p) => (
            <li key={p.id}>
              <span title={p.targets.map((t) => t.id).join("、")}>{p.name}{p.targets.some((t) => t.kind !== "plugin") ? <> <code>{p.targets.filter((t) => t.kind !== "plugin").map((t) => t.id).join("、")}</code></> : null}</span>
              <span className="market-result-actions">{!readingBack && !readbackError && renderResultActions?.(p)}</span>
            </li>
          ))}
        </ul>
        {readingBack && <p role="status">{en ? "Reading local resources…" : "正在读取本机资源…"}</p>}
        {readbackError && <div className="market-issue" role="alert">{en ? "Could not read back the local resource. " : "本机资源读回失败。"}{readbackError}<Button size="small" onClick={() => void readBack(installed)}>{en ? "Retry readback" : "重试读回"}</Button></div>}
        <div className="market-actions">
          {renderManageInstalledBtn(installed.target.targets[0]?.id ?? installed.target.pluginRelease?.pluginId)}
          <Button disabled={saving} onClick={onCancel}>{en ? "Back to market" : "返回市场"}</Button>
        </div>
      </section>
    );
  }

  const target = preview?.target;
  const packageByTargetKey = new Map<string, MarketPackage>();
  const packageBySlug = new Map<string, MarketPackage>();
  for (const pkg of preview?.packages ?? []) {
    for (const t of pkg.targets) packageByTargetKey.set(`${t.kind}:${t.id}`, pkg);
    packageBySlug.set(`${pkg.type}:${pkg.id.includes("/") ? pkg.id.slice(pkg.id.indexOf("/") + 1) : pkg.id}`, pkg);
  }
  const resolveToolName = (tool: { kind: string; id: string }) => (packageByTargetKey.get(`${tool.kind}:${tool.id}`) ?? packageBySlug.get(`${tool.kind}:${tool.id}`))?.name ?? tool.id;
  const localReadyById = new Map((preview?.seatIdentityPlan?.localReadyIdentities ?? []).map((x) => [x.localId, x]));
  const resolveIdentName = (rawId: string | undefined) => {
    if (!rawId) return undefined;
    const id = rawId.trim();
    const localName = localReadyById.get(id)?.name?.trim();
    if (localName) return localName;
    const planName = preview?.seatIdentityPlan?.identities.find((i) => i.templateIdentityId === id || i.lockedHistorical?.localId === id)?.name?.trim();
    if (planName) return planName;
    const slug = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
    return (packageByTargetKey.get(`identity:${slug}`) ?? packageBySlug.get(`identity_template:${slug}`))?.name ?? slug;
  };

  const heroSummary = target?.groupSource?.description ?? target?.secretarySource?.description ?? target?.identitySource?.description
    ?? target?.skillSource?.description ?? target?.mcpSource?.description ?? target?.providerSource?.description
    ?? target?.summary ?? (pin.commit === "local" ? target?.publishedPurpose : undefined);

  const effectiveSecPlan = (() => {
    const seat = preview?.seatIdentityPlan?.seats[0];
    if (!target?.secretarySource || !seat) return null;
    const active = seat.entries.filter((e) => (options.identityBindings?.[e.depMarketId] ?? e.effectiveChoice).mode !== "omit");
    const backupCount = Math.max(0, active.length - 1);
    if (secIdentityConflict) {
      const pending = !secIdentityConflict.choice || !secIdentityConflict.resolvedLocalId;
      return { primaryName: pending ? undefined : resolveReadableName(resolveIdentName(secIdentityConflict.resolvedLocalId!), en ? "Local identity" : "本机身份"), pendingPrimaryDecision: pending, backupCount };
    }
    const first = active[0];
    const ch = first ? (options.identityBindings?.[first.depMarketId] ?? first.effectiveChoice) : undefined;
    const primaryName = !first || !ch ? undefined : ch.mode === "use-existing" ? resolveReadableName(localReadyById.get(ch.localId)?.name, en ? "Local identity" : "本机身份") : first.name;
    return { primaryName, pendingPrimaryDecision: false, backupCount };
  })();

  const heroMetrics: string[] = [];
  if (target?.groupSource) {
    const g = target.groupSource;
    const lead = g.members.find((m) => m.id === g.leadMemberId);
    heroMetrics.push(en ? `${g.members.length} roles` : `${g.members.length} 个岗位`);
    if (lead) heroMetrics.push((en ? "Lead: " : "负责人：") + (lead.resolvedName?.trim() || resolveIdentityNameTemplate(lead.overrideName?.trim() || lead.name, resolveIdentName(lead.identity), [lead.identity, lead.harness, lead.id])));
    const fb = formatFallbackPolicy(g.fallback, en);
    if (fb) heroMetrics.push(fb);
    if (g.patrol?.enabled) heroMetrics.push(en ? `Patrol every ${g.patrol.intervalMinutes ?? 10}m` : `每 ${g.patrol.intervalMinutes ?? 10} 分钟巡检`);
  } else if (target?.secretarySource) {
    const s = target.secretarySource;
    const primaryName = effectiveSecPlan ? effectiveSecPlan.primaryName : (resolveIdentName(s.identity) ?? s.identityHint?.name);
    if (effectiveSecPlan?.pendingPrimaryDecision) heroMetrics.push(en ? "Primary: Decision required" : "主身份：待确认");
    else if (primaryName) heroMetrics.push((en ? "Primary: " : "主身份：") + primaryName);
    const backupCount = effectiveSecPlan ? effectiveSecPlan.backupCount : (s.fallbackIdentities?.length ?? 0);
    if (backupCount > 0) heroMetrics.push(en ? `${backupCount} backup(s)` : `${backupCount} 个替补`);
    const fb = formatFallbackPolicy(s.fallback, en);
    if (fb) heroMetrics.push(fb);
    if (s.patrolIntervalMinutes && s.patrolIntervalMinutes > 0) heroMetrics.push(en ? `Patrol ${s.patrolIntervalMinutes}m` : `每 ${s.patrolIntervalMinutes} 分钟巡检`);
    if (s.recommendedGovernance?.permissionMode) heroMetrics.push((en ? "Permission: " : "执行权限：") + permissionModeBadgeLabel(s.recommendedGovernance.permissionMode));
  } else if (target?.type === "identity_template" && target.identity) {
    if (target.identity.model) heroMetrics.push(target.identity.model);
    if (target.identity.reasoningEffort) heroMetrics.push(en ? `Effort ${target.identity.reasoningEffort}` : `思考 ${target.identity.reasoningEffort}`);
  } else if (target?.type === "skill" && target.skillSource?.files?.length) {
    heroMetrics.push(en ? `${target.skillSource.files.length} file(s)` : `含 ${target.skillSource.files.length} 个文件`);
  } else if (target?.type === "mcp" && target.mcpSource) {
    if (target.mcpSource.transport) heroMetrics.push(ENUM_VALUE_LABELS[target.mcpSource.transport]?.[en ? 1 : 0] ?? target.mcpSource.transport);
    const credCount = (target.mcpSource.envKeys?.length ?? 0) + (target.mcpSource.headerKeys?.length ?? 0);
    if (credCount > 0) heroMetrics.push(en ? `${credCount} credential(s)` : `需配 ${credCount} 项凭据`);
  } else if (target?.type === "provider_preset" && target.providerSource) {
    if (target.providerSource.defaultAuthMode) heroMetrics.push(ENUM_VALUE_LABELS[target.providerSource.defaultAuthMode]?.[en ? 1 : 0] ?? target.providerSource.defaultAuthMode);
    if (target.providerSource.supportedProtocols?.length) heroMetrics.push(en ? `${target.providerSource.supportedProtocols.length} protocol(s)` : `${target.providerSource.supportedProtocols.length} 种协议`);
    if (target.providerSource.defaultModel) heroMetrics.push(target.providerSource.defaultModel);
  } else if (target?.pluginRelease) {
    heroMetrics.push(target.pluginRelease.targetCompatible ? (en ? "Platform compatible" : "平台兼容") : (en ? "Platform incompatible" : "平台不兼容"));
    heroMetrics.push(target.pluginRelease.signatureValid ? (en ? "Signature verified" : "验签通过") : (en ? "Signature invalid" : "验签失败"));
  }

  const securityPackages = preview ? [...new Set(unconfirmedSecurityReviews.map((r) => r.packageId))].map((id) => preview.packages.find((p) => p.id === id)).filter((p): p is P => Boolean(p)) : [];
  const extraSecurityReviews = unconfirmedSecurityReviews.filter((r) => !securityPackages.some((p) => p.id === r.packageId));
  const isLocalPlugin = pin.commit === "local";
  const primaryButtonLabel = alreadyInstalledUpToDate && !hasWriteChanges ? (en ? "No changes to apply" : "当前配置无改动")
    : hasPendingUpgrade ? (hasMergeUpgrade ? (en ? `Confirm merge & update to v${pin.version}` : `确认合并并更新到 v${pin.version}`) : (en ? `Confirm update to v${pin.version}` : `确认更新到 v${pin.version}`))
      : installedCopies.length > 0 && hasWriteChanges ? (en ? "Apply changes" : "应用配置并安装")
        : isLocalPlugin ? (en ? "Install bundled" : "一键安装")
          : (en ? "Download & install" : "下载并安装");
  const primaryButton = (
    <Button variant="primary" data-action="market-install-primary" disabled={!canSubmit || (alreadyInstalledUpToDate && !hasWriteChanges)} busy={saving} onClick={handlePrimaryInstallClick}>{primaryButtonLabel}</Button>
  );
  const pkgNameById = new Map((preview?.packages ?? []).map((p) => [p.id, p.name]));
  const keptIds = options.keepExisting ?? [];
  const normalChanges = (preview?.changes ?? []).filter((c) => !c.collision && !(c.action === "replace" && !c.confirmed));
  const visibleIssues = blockingIssues.filter((issue) => !(issue.code === "MARKET_CHOICE_REQUIRED" && conflictEntries.length > 0));
  const blockingTrustPkgs = (preview?.packages ?? []).filter((p) => p.communityPluginRelease && (p.communityPluginRelease.trustIntent || p.communityPluginRelease.revocationStatus !== "clear"));
  const blockingBrowserPkgs = (preview?.packages ?? []).filter((p) => p.browserProfile?.status === "collision-confirm-required");
  const authNoticePkgs = (preview?.packages ?? []).filter((p) => p.requiresAuthorization);
  const hasBlockingAdvancedAlert = blockingBrowserPkgs.length > 0
    || visibleIssues.some((issue) => Boolean(issue.packageId) && issue.code !== "SEAT_IDENTITY_REQUIRED" && issue.code !== "COMMUNITY_TRUST_REQUIRED");

  const buildStaticChainEntries = (
    prefix: string, primaryId: string | undefined, primaryFallback: string | undefined, primaryHint: MarketIdentityHintView | undefined,
    fallbacks?: readonly string[], fallbackHints?: Record<string, MarketIdentityHintView>,
  ) => [
    ...(primaryId || primaryFallback ? [{ key: `${prefix}:0`, name: resolveIdentName(primaryId) ?? primaryFallback ?? primaryId!, role: "primary" as const, hint: primaryHint }] : []),
    ...(fallbacks ?? []).map((fb, i) => ({ key: `${prefix}:${i + 1}`, name: resolveIdentName(fb) ?? fb, role: "fallback" as const, hint: fallbackHints?.[fb] })),
  ];

  const renderCoreBody = () => {
    if (!preview || !target) return null;
    if (target.groupSource) {
      const group = target.groupSource;
      const resolveMemberDisplayName = (m: MarketGroupTemplateSource["members"][number]) =>
        m.resolvedName?.trim() || resolveIdentityNameTemplate(m.overrideName?.trim() || m.name, resolveIdentName(m.identity), [m.identity, m.harness, m.id]) || m.id;
      const resolvedMembers = group.members.map((m) => ({ ...m, name: resolveMemberDisplayName(m), isDynamicName: hasIdentityNamePlaceholder(m.overrideName?.trim() || m.name) }));
      const seatExtras = new Map<string, SeatVisualExtra>(resolvedMembers.map((m) => [m.id, {
        isLead: m.id === group.leadMemberId, isPatrol: Boolean(group.patrol?.enabled && group.patrol.memberId === m.id),
        isDynamicName: m.isDynamicName, permissionMode: m.permissionMode, tools: m.tools, instructions: m.instructions,
      }]));
      const hasElevatedSeatPerms = group.members.some((m) => m.permissionMode === "edits" || m.permissionMode === "full-access");
      const staticSeats: UnifiedSeatRow[] = resolvedMembers.map((m) => ({
        seatKey: m.id, seatName: m.name, seatRole: m.role, fallbackPolicy: group.fallback,
        entries: buildStaticChainEntries(m.id, m.identity, m.harness, m.identityHint, m.fallbackIdentities, m.fallbackIdentityHints),
      }));
      const seatByKey = new Map((preview.seatIdentityPlan?.seats ?? []).map((s) => [s.seatKey, s]));
      const resolveOrgIdentity = (member: { id: string; identity?: string; harness?: string }): MarketOrgMemberIdentityMeta | undefined => {
        const seat = seatByKey.get(member.id);
        const raw = group.members.find((m) => m.id === member.id);
        const primary = resolveIdentName(member.identity) ?? member.harness;
        const backups = seat ? seat.entries.slice(1).map((e) => e.name) : (raw?.fallbackIdentities ?? []).map((fb) => resolveIdentName(fb) ?? fb);
        if (!primary && backups.length === 0) return undefined;
        return { label: primary || backups[0], chainLabel: backups.length > 0 ? [primary, ...backups].filter(Boolean).join(" → ") : undefined, fallbackCount: backups.length };
      };
      return (
        <>
          <SeatIdentitySection title={en ? "Roles & fallback chains" : "岗位与替补链配置"} plan={preview.seatIdentityPlan} gateways={preview.gateways} staticSeats={staticSeats}
            seatExtras={seatExtras} options={options} onChange={edit} interactive={showSetupForm && !saving && !readOnly} previewReady={current} en={en} resolveToolName={resolveToolName}
            orgChartNode={<MarketOrgChartView group={{ name: target.name, leadMemberId: group.leadMemberId, patrol: group.patrol, idleWatch: group.idleWatch, orgChart: group.orgChart, members: resolvedMembers }} en={en} resolveIdentity={resolveOrgIdentity} />} />
          {hasElevatedSeatPerms && showSetupForm && !readOnly && (
            <label className="market-check">
              <input type="checkbox" disabled={saving} checked={Boolean(options.groups?.[target.id]?.applyRecommendedPermissions ?? group.applyRecommendedPermissions)}
                onChange={(e) => edit({ ...options, groups: { ...options.groups, [target.id]: { applyRecommendedPermissions: e.target.checked } } })} />
              <span>{en ? "Apply template's elevated seat execution permissions on install" : "安装时启用模板声明的高权限席位配置（未勾选按引擎默认，更新保留本机值）"}</span>
            </label>
          )}
          {((group.sharedTools && group.sharedTools.length > 0) || group.rules) && (
            <section className="market-section-card" aria-label={en ? "Group rules & shared tools" : "默认组规矩与共享工具"}>
              <h3>{en ? "Group rules & shared tools" : "默认组规矩与共享工具"}</h3>
              {group.sharedTools && group.sharedTools.length > 0 && <TagRow label={en ? "Shared tools: " : "共享工具："} items={group.sharedTools.map(resolveToolName)} />}
              <ProseDisclosure summary={en ? "Read default group rules" : "展开查看默认组规矩"} text={group.rules} />
            </section>
          )}
        </>
      );
    }

    if (target.secretarySource) {
      const sec = target.secretarySource;
      const gov = sec.recommendedGovernance;
      const isDynamicName = hasIdentityNamePlaceholder(sec.name);
      const pendingDynamicName = Boolean(isDynamicName && effectiveSecPlan?.pendingPrimaryDecision);
      const displayName = pendingDynamicName ? undefined
        : (sec.name && isDynamicName && effectiveSecPlan?.primaryName ? resolveIdentityNameTemplate(sec.name, effectiveSecPlan.primaryName) : undefined) || sec.resolvedName?.trim() || sec.name?.trim();
      const soulSummary = summarizeSecretarySoul(sec.soul, sec.memory);
      const staticSecEntries = buildStaticChainEntries("sec", sec.identity, undefined, sec.identityHint, sec.fallbackIdentities, sec.fallbackIdentityHints);
      const hasRecommendedGov = Boolean((gov?.approvalMode && gov.approvalMode !== "manual") || gov?.permissionMode === "edits" || gov?.permissionMode === "full-access" || (gov?.permissions && Object.values(gov.permissions).some(Boolean)));
      return (
        <>
          <section className="market-section-card" aria-label={en ? "Secretary persona" : "秘书人格与准则"}>
            {!pendingDynamicName && displayName && (isDynamicName || displayName !== target.name) && (
              <p className="market-field-note">
                {isDynamicName ? (en ? `Installed display name: ${displayName} (updates with bound identity).` : `安装后名称：「${displayName}」（随绑定身份自动更新）。`)
                  : (en ? `Installed display name: ${displayName}.` : `安装后名称：「${displayName}」。`)}
              </p>
            )}
            {soulSummary && (
              <div className="market-soul-overview" data-soul-overview="">
                <span className="market-blueprint-label">{en ? "Secretary persona & guidelines (SOUL.md)" : "秘书人格与工作准则（SOUL.md）"}</span>
                {soulSummary.title && <strong className="market-soul-title">{soulSummary.title}</strong>}
                {soulSummary.persona && <p className="market-soul-persona">{soulSummary.persona}</p>}
                {soulSummary.guidelines.length > 0 && <ul className="market-soul-guidelines">{soulSummary.guidelines.map((line, idx) => <li key={idx}>{line}</li>)}</ul>}
              </div>
            )}
            <ProseDisclosure summary={en ? "Full SOUL.md (style & boundaries)" : "展开完整 SOUL.md（风格与边界）"} text={sec.soul} />
            <ProseDisclosure summary={en ? "Full MEMORY.md (initial memory)" : "展开完整 MEMORY.md（初始记忆）"} text={sec.memory} />
          </section>
          {(preview.seatIdentityPlan?.seats.length || staticSecEntries.length > 0) && (
            <SeatIdentitySection title={en ? "Primary & fallback identity chain" : "主身份与替补链配置"} plan={preview.seatIdentityPlan} gateways={preview.gateways}
              staticSeats={staticSecEntries.length > 0 ? [{ seatKey: "secretary", seatName: displayName || target.name, fallbackPolicy: sec.fallback, entries: staticSecEntries }] : undefined}
              options={options} onChange={edit} interactive={showSetupForm && !saving && !readOnly} previewReady={current}
              primaryIdentityConflict={secIdentityConflict} en={en} resolveToolName={resolveToolName} />
          )}
          {showSetupForm && !readOnly && hasRecommendedGov && (
            <label className="market-check">
              <input type="checkbox" disabled={saving} checked={Boolean(options.secretaries?.[target.id]?.applyRecommendedGovernance ?? sec.applyRecommendedGovernance)}
                onChange={(e) => edit({ ...options, secretaries: { ...options.secretaries, [target.id]: { applyRecommendedGovernance: e.target.checked } } })} />
              <span>{en ? "Apply template's recommended governance & execution permissions on install" : "安装时启用模板建议的治理与高权限执行配置（未勾选按引擎默认，更新保留本机值）"}</span>
            </label>
          )}
        </>
      );
    }

    if (target.type === "identity_template" && (target.identitySource || target.identity)) {
      const ident = target.identitySource;
      if (!ident?.tools?.length && !ident?.systemPrompt) return null;
      return (
        <section className="market-section-card" aria-label={en ? "Identity details" : "身份配置详情"}>
          <h3>{en ? "Identity details" : "身份配置详情"}</h3>
          {ident.tools && ident.tools.length > 0 && <TagRow label={en ? "Mounted tools: " : "配备工具："} items={ident.tools.map(resolveToolName)} />}
          <ProseDisclosure summary={en ? "View system prompt" : "展开查看系统提示词"} text={ident.systemPrompt} />
        </section>
      );
    }

    if (target.type === "skill" && target.skillSource) {
      const skill = target.skillSource;
      if (!skill.body && !skill.files?.length) return null;
      return (
        <section className="market-section-card" aria-label={en ? "Skill guide" : "技能说明"}>
          <h3>{en ? "Skill guide" : "技能说明"}</h3>
          {skill.files && <TagRow label={en ? "Included files: " : "包含文件："} items={skill.files} />}
          <ProseDisclosure summary={en ? "Read SKILL.md guide" : "展开查看 SKILL.md 正文"} text={skill.body} />
        </section>
      );
    }

    if (target.type === "mcp" && target.mcpSource) {
      const mcp = target.mcpSource;
      return (
        <section className="market-section-card" aria-label={en ? "MCP connection details" : "MCP 接入方式"}>
          <h3>{en ? "Connection details" : "接入方式"}</h3>
          <DlRows rows={[
            target.source === "community" && [en ? "Publisher" : "社区来源", `@${target.ownerGithub || "community"}`],
            mcp.transport && [en ? "Transport" : "连接方式", ENUM_VALUE_LABELS[mcp.transport]?.[en ? 1 : 0] ?? mcp.transport],
            mcp.command && [en ? "Command" : "启动命令", <code>{[mcp.command, ...(mcp.args ?? [])].join(" ")}</code>],
            mcp.url && [en ? "Endpoint" : "服务地址", <code>{mcp.url}</code>],
          ]} />
          <TagRow label={en ? "Credentials after install: " : "安装后需配置凭据："} items={[...(mcp.envKeys ?? []), ...(mcp.headerKeys ?? [])]} />
        </section>
      );
    }

    if (target.type === "provider_preset" && target.providerSource) {
      const prov = target.providerSource;
      const protoLabels: Record<string, string> = { "openai-chat": "OpenAI Chat", "openai-responses": "OpenAI Responses", "anthropic-messages": "Anthropic Messages" };
      const capPills = [prov.capabilities?.listModels && (en ? "Model discovery" : "自动拉取模型列表"), prov.capabilities?.queryQuota && (en ? "Quota check" : "查询额度"), prov.capabilities?.classifyError && (en ? "Error classification" : "错误归类")].filter(Boolean) as string[];
      return (
        <section className="market-section-card" aria-label={en ? "Provider configuration" : "供应商配置"}>
          <h3>{en ? "Provider configuration" : "接入概览"}</h3>
          <DlRows rows={[
            prov.defaultAuthMode && [en ? "Auth" : "默认认证", ENUM_VALUE_LABELS[prov.defaultAuthMode]?.[en ? 1 : 0] ?? prov.defaultAuthMode],
            prov.defaultUpstreamUrl && [en ? "Endpoint" : "默认地址", <code>{prov.defaultUpstreamUrl}</code>],
            prov.defaultModel && [en ? "Default model" : "默认模型", prov.defaultModel],
          ]} />
          {prov.supportedProtocols && <TagRow label={en ? "Protocols: " : "支持协议："} items={prov.supportedProtocols.map((p) => protoLabels[p] ?? p)} />}
          <TagRow label={en ? "Capabilities: " : "支持能力："} items={capPills} />
        </section>
      );
    }
    return null;
  };

  const renderConfirmCard = (c: MarketChange, mode: "overwrite" | "dangling") => (
    <TargetConfirmCard key={`${c.packageId}/${c.target.kind}/${c.target.id}`} mode={mode} change={c} pkgName={pkgNameById.get(c.packageId)}
      checked={Boolean(c.confirmationId && options.confirmations?.includes(c.confirmationId))}
      onConfirm={() => c.confirmationId && confirmOverwrite(c.confirmationId)}
      onKeepExisting={mode === "overwrite" && c.canKeepExisting ? () => updateKept(c.packageId, true) : undefined}
      onSaveAsNewCopy={c.suggestedLocalId ? () => updateKept(c.packageId, false, c.suggestedLocalId!) : undefined} en={en} />
  );

  const installedBox = preview && installedCopies.length > 0 ? (
    <section className="market-installed-box" aria-label={en ? "Installed on this machine" : "已安装在本机"}>
      <div className="market-installed-head">
        <h3>{en ? "Installed locally" : "已安装在本机"}</h3>
        {renderManageInstalledBtn(installedCopies[0]?.target.id)}
      </div>
      <ul className="market-installed-list">
        {installedCopies.map((copy) => {
          const { target: copyTarget, version } = copy;
          const pluginState = copyTarget.kind === "plugin" ? getPluginState?.(copyTarget.id) : undefined;
          const installedPlugin = pluginState && pluginState.source !== "available" ? pluginState : undefined;
          const pluginDisabled = installedPlugin?.enabled === false;
          const actionBusy = saving || Boolean(uninstallingKey) || Boolean(togglingPluginId);
          return (
            <li key={`${copyTarget.kind}:${copyTarget.id}`} className="market-installed-row">
              <span className="market-installed-meta">
                {copyTarget.kind === "plugin" ? <strong title={copyTarget.id}>{heroTitle}</strong> : <code>{copyTarget.id}</code>} <small className="market-num">v{version}</small>
                {installedPlugin && (
                  <span className={`market-chip${installedPlugin.loadError ? " is-waiting" : pluginDisabled ? "" : " is-ok"}`}>
                    {installedPlugin.loadError ? (en ? "Load error" : "加载异常") : pluginDisabled ? (en ? "Disabled" : "已停用") : (en ? "Enabled" : "已启用")}
                  </span>
                )}
              </span>
              <span className="market-installed-actions">
                {onViewLocal && <Button size="small" variant="quiet" disabled={actionBusy} onClick={() => onViewLocal(copyTarget, preview.target)}>{en ? "View local" : "去本地查看"}</Button>}
                {onTogglePluginEnabled && copy.uninstallable && installedPlugin && (
                  <Button size="small" variant="quiet" data-action="market-toggle-plugin" busy={togglingPluginId === copyTarget.id} disabled={actionBusy} onClick={() => void runTogglePluginEnabled(copyTarget.id, pluginDisabled)}>
                    {pluginDisabled ? (en ? "Enable" : "启用") : (en ? "Disable" : "停用")}
                  </Button>
                )}
                {renderInstalledActions?.(copy, { pkg: preview.target, options, current, edit, totalCopies: installedCopies.length })}
                {onUninstallLocal && copy.uninstallable && <Button size="small" variant="quiet" disabled={actionBusy} onClick={() => { clearErrors(); setRemoveBrowsers(false); setConfirmUninstall(copyTarget); }}>{en ? "Uninstall" : "卸载"}</Button>}
              </span>
            </li>
          );
        })}
      </ul>
      {renderInstalledFooter?.({ pkg: preview.target, options, current, edit })}
    </section>
  ) : null;

  const setupAndActions = (
    <>
      {preview && showSetupForm && (
        <fieldset disabled={saving || readOnly} className="market-setup">
          <legend className="market-sr">{en ? "Install options" : "安装选项"}</legend>
          {preview.packages.some((p) => p.requiresWorkspace) && (
            <section className="market-section-card">
              <h3>{en ? "Local working folder" : "本地工作目录"}</h3>
              <DirectoryPickerField title={en ? "Choose working directory accessible by this MCP" : "选择资源可访问的工作目录"}
                value={options.workspace ?? preview.effectiveOptions?.workspace ?? ""} onChange={(workspace) => edit({ ...options, workspace })} />
            </section>
          )}
          {blockingTrustPkgs.map((p) => (
            <section key={`trust-${p.id}`} className="market-section-card">
              <CommunityReleaseDetails release={p.communityPluginRelease!} en={en} review={current && !readOnly && p.communityPluginRelease!.trustIntent && bridge ? () => void trustPublisher(p) : undefined} />
            </section>
          ))}
          {authNoticePkgs.map((p) => <p key={`auth-${p.id}`} className="market-field-note">{en ? `${p.name}: enter the full Authorization header value in the local credentials panel after install.` : `${p.name}：安装后请在本机凭据面板填写完整的 Authorization 值。`}</p>)}
          {renderUpgradeDiff ? renderUpgradeDiff({ preview, options, onSelectChoice: setConflictChoice, secIdentityConflict, onlySecIdentityConflict, resolveIdentName, renderFieldValue: renderFieldDiffValue, en }) : conflictEntries.length > 0 && (
            <section className="market-conflict-section" aria-label={secIdentityConflict ? (en ? "Resolve identity binding conflicts" : "处理身份绑定与配置冲突") : (en ? "Resolve update conflicts" : "处理更新字段冲突")}>
              <h3>{onlySecIdentityConflict ? (en ? "Identity binding conflict" : "检测到身份绑定冲突") : secIdentityConflict ? (en ? "Identity & configuration conflicts" : "检测到身份绑定与配置冲突") : (en ? "Choose how to resolve local changes" : "检测到本机与新版存在字段冲突")}</h3>
              <p className="market-field-note">{onlySecIdentityConflict ? (en ? "Your local secretary currently binds a different identity from the one selected for this update. Choose which identity to apply:" : "本机当前绑定的身份与本次选择不同，请选择保留本机或采纳本次选定的身份：") : secIdentityConflict ? (en ? "The bound identity or configuration differs from your local settings. Choose which value to apply for each item:" : "以下绑定身份或配置与本机当前值存在差异，请逐项选择保留本机或采纳所选方案：") : (en ? "Pick whether to keep your local value or adopt the new version for each conflicted field:" : "以下配置在本机已修改且市场新版有更新，请选择保留本机或采纳新版：")}</p>
              <div className="market-overwrite-list">
                {conflictEntries.map(({ item, conflicts }) => (
                  <ConflictChoiceCard key={`${item.packageId}:${item.localId}`} item={item} conflicts={conflicts} selectedChoices={options.choices?.[item.packageId]} onSelectChoice={(fieldId, choice) => setConflictChoice(item.packageId, fieldId, choice)} resolveIdentName={resolveIdentName} en={en} />
                ))}
              </div>
            </section>
          )}
          {unconfirmedOverwrites.length > 0 && (
            <section className="market-overwrite-section">
              <h3>{en ? "Existing local configuration found" : "本机已有同名配置，请选择处理方式"}</h3>
              <p className="market-field-note">{en ? "Choose whether to keep your existing local configuration or save this item as a new copy:" : "你可以保留本机现有配置，或另存为新副本避免覆盖："}</p>
              <div className="market-overwrite-list">{unconfirmedOverwrites.map((c) => renderConfirmCard(c, "overwrite"))}</div>
            </section>
          )}
          {danglingChanges.length > 0 && (
            <section className="market-overwrite-section" aria-label={en ? "Tool combination references to restore" : "待确认恢复的工具组合引用"}>
              <div className="market-overwrite-list">{danglingChanges.map((c) => renderConfirmCard(c, "dangling"))}</div>
            </section>
          )}
          {keptIds.length > 0 && (
            <section className="market-kept-section">
              <p className="market-field-note">{en ? "Keeping existing local config (unchanged):" : "已选择保留本机现有配置（本次不会修改）："}</p>
              <ul className="market-kept-list">
                {keptIds.map((pkgId) => <li key={pkgId} className="market-kept-row"><span>{pkgNameById.get(pkgId) ?? pkgId}</span><Button size="small" variant="quiet" onClick={() => updateKept(pkgId, false)}>{en ? "Change choice" : "改回查看选项"}</Button></li>)}
              </ul>
            </section>
          )}
          {visibleIssues.length > 0 && (
            <section className="market-issue" aria-label={en ? "Required before installation" : "安装前需处理"}>
              <h3>{en ? "Required before installation" : "安装前需处理"}</h3>
              <ul>
                {visibleIssues.map((issue, i) => <li key={i} data-issue-code={issue.code}>{formatMarketIssueMessage(issue, en)}{issue.packageId && <small> {pkgNameById.get(issue.packageId) ?? issue.packageId}</small>}</li>)}
              </ul>
            </section>
          )}
        </fieldset>
      )}
      {invalidRelease && !preview?.issues.length && <p className="market-issue" role="alert">{en ? "This plugin release cannot be installed. Refresh its verification details." : "当前插件发行未通过采用检查，请重新预览。"}</p>}
      <div className="market-actions">
        {isLocalPlugin ? (
          installedCopies.length === 0 ? primaryButton : null
        ) : showSetupForm ? (
          <>{primaryButton}{(alreadyInstalledUpToDate || (reinstallExpanded && installedCopies.length > 0 && !hasPendingUpgrade)) && <Button variant="quiet" disabled={saving} onClick={() => { setReinstallExpanded(false); setOptions({}); }}>{en ? "Collapse options" : "收起选项"}</Button>}</>
        ) : <Button size="small" variant="quiet" disabled={saving} onClick={() => setReinstallExpanded(true)}>{en ? "Install another copy or adjust local ID" : "另装新副本或调整本机 ID"}</Button>}
        {(error || actionFailed || (!isLocalPlugin && (blockingIssues.length > 0 || invalidRelease))) ? <Button disabled={saving} onClick={retry}>{en ? "Refresh preview" : "重新预览"}</Button> : null}
        <Button variant="quiet" disabled={saving} onClick={onCancel}>{alreadyInstalledUpToDate ? (en ? "Back to market" : "返回市场") : (en ? "Cancel" : "取消")}</Button>
      </div>
    </>
  );

  return (
    <section className="market-inspector" data-upgrade-mode={hasPendingUpgrade ? "true" : undefined} aria-label={alreadyInstalledUpToDate ? (en ? "Installed resource details" : "已安装资源详情") : (en ? "Resource preview" : "资源详情预览")}>
      <header className="market-hero">
        <div className="market-hero-top">
          <div className="market-hero-badges">
            {target && <span className="market-chip">{marketTypeName(target.type, en)}</span>}
            {!(choices.length > 0 && (versions.length > 1 || selectedIndex < 0)) && <span className="market-chip market-num">v{pin.version}</span>}
            {target?.source && <span className="market-chip">{target.source === "official" ? (en ? "Official" : "官方") : (en ? "Community" : "社区")}</span>}
            {alreadyInstalledUpToDate && <span className="market-chip is-ok">{en ? "Up to date" : "本机已是最新"}</span>}
            {hasPendingUpgrade && <span className="market-chip is-waiting">{en ? "Update ready" : "可更新"}</span>}
            {readOnly && <span className="market-chip is-waiting">{en ? "Read-only" : "只读预览"}</span>}
            {choices.length > 0 && (versions.length > 1 || selectedIndex < 0) && (
              <PaperSelect size="small" hideLabel allowEmpty={false} disabled={saving} className="market-hero-version-select"
                label={en ? "Select version" : "选择版本"} values={selectedIndex >= 0 ? [String(selectedIndex)] : []}
                placeholder={selectedIndex < 0 ? `${en ? "Linked version" : "链接指定的快照"} · ${pin.version}` : undefined}
                options={choices.map((_, index) => ({ value: String(index), label: versionOptionLabels[index] }))}
                onChange={(next) => { const r = next[0] ? choices[Number(next[0])] : undefined; if (r) onSelect(marketPin(r)); }} />
            )}
          </div>
          <Button size="small" variant="quiet" className="market-inspector-back" data-action="market-detail-back" disabled={saving} onClick={onCancel}>{en ? "← Back to list" : "← 返回列表"}</Button>
        </div>
        <div className="market-hero-main">
          {targetAvatar && <AvatarBadge src={targetAvatar} name={heroTitle} size="xl" label={heroTitle} />}
          <div className="market-hero-copy">
            <h2 className="market-hero-title" title={pin.id}>{heroTitle}</h2>
            {heroSummary && <p className="market-hero-summary">{heroSummary}</p>}
            {heroMetrics.length > 0 && <div className="market-hero-metrics">{heroMetrics.map((m, i) => <span key={i} className="market-blueprint-pill">{m}</span>)}</div>}
          </div>
        </div>
        {pinnedRelease?.revocation && !target?.communityPluginRelease && <p className="market-issue" role="status"><MarketReleaseNotice {...pinnedRelease.revocation} en={en} /></p>}
      </header>
      {error && (
        <div role="alert" className="market-issue">
          {error}
          {stalePreviewOnError && <p className="market-field-note">{en ? "Preview below reflects your previous valid settings; adjust options or click Refresh preview." : "下方预览仍为修改参数前的旧结果；修正选项或点击「重新预览」后将刷新。"}</p>}
        </div>
      )}
      {!current && !error && <p role="status" className="market-loading-note">{en ? "Loading resource details…" : "正在读取资源详情…"}</p>}
      {hasPendingUpgrade ? <>{setupAndActions}{renderCoreBody()}{preview && renderTargetOverview?.(preview.target)}{installedBox}</> : <>{installedBox}{renderCoreBody()}{preview && renderTargetOverview?.(preview.target)}{setupAndActions}</>}

      <details className="market-advanced-drawer" open={hasBlockingAdvancedAlert || undefined}>
        <summary>
          {en ? "Advanced options & verification" : "高级选项与版本校验"}
          {preview ? <span className="market-advanced-meta market-num">{en ? `${preview.packages.length} item(s) · ${normalChanges.length} change(s)` : `${preview.packages.length} 项资源 · ${normalChanges.length} 项变更`}</span> : null}
        </summary>
        <div className="market-advanced-body">
          <div className="market-advanced-block">
            <h4>{en ? "Release verification" : "版本与来源校验"}</h4>
            <DlRows rows={[
              [en ? "Resource ID" : "资源 ID", <code>{pin.id}</code>],
              [en ? "Git Commit" : "提交哈希", <code>{pin.commit}</code>],
              preview && [en ? "Catalog revision" : "目录修订", <span className="market-num">{preview.catalog_revision}</span>],
              target?.content_sha256 && [en ? "SHA-256" : "内容摘要", <code>{target.content_sha256}</code>],
            ]} />
          </div>
          {preview && showSetupForm && (
            <div className="market-advanced-block">
              <h4>{en ? "Local IDs & included packages" : "自定义本机 ID 与包含资源"}</h4>
              <ol className="market-packages">
                {preview.packages.map((p) => (
                  <li key={p.id} className="market-package-item">
                    <div className="market-package-item-head"><strong>{p.name}</strong><span>{marketTypeName(p.type, en)} · v{p.version}</span></div>
                    <MarketPackageFields pkg={p} options={options} onChange={edit} />
                    {p.pluginRelease && <PluginReleaseDetails release={p.pluginRelease} en={en} />}
                    {p.communityPluginRelease && !blockingTrustPkgs.includes(p) && <CommunityReleaseDetails release={p.communityPluginRelease} en={en} />}
                    {renderPackageControls?.({ pkg: p, options, current, edit })}
                    {p.dependency_lock.length > 0 && <p className="market-pin">{en ? "Pinned dependencies: " : "锁定依赖："}{p.dependency_lock.map((dep) => `${dep.id}@v${dep.version}`).join(", ")}</p>}
                  </li>
                ))}
              </ol>
            </div>
          )}
          {normalChanges.length > 0 && (
            <div className="market-advanced-block">
              <h4>{summarizeLocalChanges(normalChanges, en)}</h4>
              <ul className="market-changes">{normalChanges.map((c) => <ChangeRow key={`${c.packageId}/${c.target.kind}/${c.target.id}`} change={c} pkgName={pkgNameById.get(c.packageId)} en={en} />)}</ul>
            </div>
          )}
        </div>
      </details>

      <ConfirmDialog open={Boolean(confirmUninstall)} danger busy={Boolean(uninstallingKey)}
        title={en ? "Confirm uninstall" : "确认卸载"} confirmLabel={en ? "Confirm uninstall" : "确认卸载"} cancelLabel={en ? "Cancel" : "取消"}
        text={confirmUninstall ? (<>
          <span>{confirmUninstall.kind === "plugin"
            ? (en ? `Uninstall “${heroTitle}”? This removes the plugin while keeping your local user data and settings.` : `确定卸载「${heroTitle}」？将移除该插件，你的本地用户数据与配置会完整保留。`)
            : (en ? `Uninstall “${confirmUninstall.id}”? This removes the local item definition and its own configuration; other local user data and files remain intact.` : `确定卸载「${confirmUninstall.id}」？将移除该本机条目定义及其专属配置，其余本地用户数据与文件会完整保留。`)}</span>
          {confirmUninstall.kind === "identity" && (
            <label className="market-check"><input type="checkbox" checked={removeBrowsers} disabled={Boolean(uninstallingKey) || saving} onChange={(e) => setRemoveBrowsers(e.target.checked)} />
              <span>{en ? "Also delete isolated browser profile (keeps web logins by default)" : "同时删除独立浏览器资料（默认保留以便重装复用）"}</span></label>
          )}
        </>) : undefined}
        onConfirm={() => { if (confirmUninstall) void runUninstall(confirmUninstall); }}
        onCancel={() => { if (!uninstallingKey) { setRemoveBrowsers(false); setConfirmUninstall(null); } }} />

      <LightDialog open={securityConfirmOpen} size="sm" busy={saving} eyebrow={en ? "Community security confirmation" : "社区资源安全确认"}
        title={en ? "Confirm before downloading" : "下载前安全确认"} onClose={() => { if (!saving) setSecurityConfirmOpen(false); }}
        footer={
          <div className="market-security-dialog-foot">
            <Button size="small" variant="quiet" disabled={saving} onClick={() => setSecurityConfirmOpen(false)}>{en ? "Cancel" : "取消"}</Button>
            <Button size="small" variant="primary" data-action="market-security-confirm" busy={saving} onClick={() => void executeInstall(unconfirmedSecurityReviews.map((r) => r.confirmationId))}>{en ? "Confirm & download" : "确认安全并下载"}</Button>
          </div>
        }
      >
        <div className="market-security-dialog-body">
          <p className="market-security-lead">{en ? "This download includes community-maintained executable plugin or MCP tool(s). Review the source and execution details before installing:" : "本次下载包含社区维护的可执行插件或 MCP 工具，将在本机运行命令或连接外部服务，请核对来源后确认下载："}</p>
          {securityPackages.map((pkg) => {
            const mcp = pkg.mcpSource; const rel = pkg.communityPluginRelease; const pr = pkg.pluginRelease;
            const trustLabel = formatPublisherTrustStatus(rel?.localTrustStatus, en);
            const credKeys = [...(mcp?.envKeys ?? []), ...(mcp?.headerKeys ?? [])];
            return (
              <div key={pkg.id} className="market-security-card">
                <div className="market-security-card-head"><strong>{pkg.name}</strong><span className="market-blueprint-pill">{marketTypeName(pkg.type, en)}</span></div>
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
          {extraSecurityReviews.length > 0 && (
            <ul className="market-security-review-list">{extraSecurityReviews.map((r) => <li key={r.confirmationId}><strong>{formatReviewLabel(r.kind, en)}</strong>{r.value ? <span> · {r.value}</span> : null}</li>)}</ul>
          )}
        </div>
      </LightDialog>
    </section>
  );
}

function CommunityReleaseDetails({ release, en, review }: { release: NonNullable<MarketPackage["communityPluginRelease"]>; en: boolean; review?: () => void }) {
  const status = release.isolationSupport === "enforced" ? (en ? "Enforced" : "已启用") : (en ? "Unsupported on this host" : "当前宿主不支持");
  return (
    <section>
      <h4>{en ? "Community publisher" : "社区发布者"}</h4>
      {release.revocationStatus !== "clear" && <p className="market-issue" role="status"><MarketReleaseNotice severity={release.revocationStatus} reason={release.revocationReason} fixedVersion={release.fixedVersion} en={en} /></p>}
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
      {review && <Button size="small" variant="primary" onClick={review}>{release.localTrustStatus === "key-rotated" ? (en ? "Review key rotation" : "复核发布者换钥") : (en ? "Review publisher trust" : "复核发布者信任")}</Button>}
    </section>
  );
}
