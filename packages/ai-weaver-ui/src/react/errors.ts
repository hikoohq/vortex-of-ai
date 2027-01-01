import { detailErrorRef, errorRef, type VortexErrorCode } from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { formatTargetDisplayLabel } from "./readable-label.js";

export interface VortexErrorIssue {
  readonly path?: string | readonly (string | number)[];
  readonly message?: string;
}

export interface VortexErrorLike {
  readonly code?: string;
  readonly name?: string;
  readonly message?: string;
  readonly details?: {
    readonly code?: string;
    readonly sysCode?: string;
    readonly userFacing?: boolean;
    readonly localized?: boolean;
    readonly issues?: readonly VortexErrorIssue[];
    readonly [key: string]: unknown;
  };
}

export type VortexErrorOverrides = Readonly<
  Record<string, string | ((error: VortexErrorLike) => string)>
>;

const ZH_MESSAGES: Record<VortexErrorCode, string> = {
  INVALID_ARGUMENT: "参数无效，请检查输入项",
  NOT_FOUND: "未找到对应记录",
  ALREADY_EXISTS: "同名项目已存在，请更换 ID 或名称",
  CONFLICT: "数据已变化或发生冲突，请刷新后重试",
  FAILED_PRECONDITION: "缺少必要前置条件，无法执行此操作",
  UNAUTHORIZED: "尚未通过身份认证",
  FORBIDDEN: "当前上下文无权执行此操作",
  UNAVAILABLE: "服务暂不可用，请稍后重试",
  NOT_SUPPORTED: "当前环境不支持此操作",
  TIMEOUT: "操作超时，请稍后重试",
  BUSY: "服务正忙，请稍后重试",
  INTERNAL: "这次操作没能完成，暂时无法确定原因。请稍后重试一次；如果反复失败，请重启 Hikoo 后再试，或前往「反馈」页提交问题。",
};

const EN_MESSAGES: Record<VortexErrorCode, string> = {
  INVALID_ARGUMENT: "Invalid argument — please check the input fields",
  NOT_FOUND: "Requested item was not found",
  ALREADY_EXISTS: "An item with this identifier already exists",
  CONFLICT: "Data changed or conflicted — refresh and try again",
  FAILED_PRECONDITION: "A required precondition is not met",
  UNAUTHORIZED: "Authentication is required",
  FORBIDDEN: "Permission denied in the current context",
  UNAVAILABLE: "Service is temporarily unavailable",
  NOT_SUPPORTED: "This operation is not supported",
  TIMEOUT: "Operation timed out",
  BUSY: "Service is busy — please try again shortly",
  INTERNAL: "This action could not be completed due to an unknown error. Please try again shortly, or restart Hikoo if the issue persists.",
};

type DetailMessageEntry = string | ((error: VortexErrorLike) => string);

const WORKSPACE_MISMATCH_RE = /registration does not match/i;
const WORKSPACE_GROUP_EXISTS_RE = /workspace already (?:has|contains) a project group/i;
const INVALID_RESOURCE_ID_RE = /invalid(?:\s+(?:hikoo\s+)?resource|\s+local\s+adapter)\s+id/i;
const NATIVE_JS_ERROR_NAMES = new Set(["TypeError", "SyntaxError", "ReferenceError", "RangeError"]);
const LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\|\/Volumes\/|\/private\/|\/tmp\/|\/var\/)[^\s"'`<>|]*/;
const TECH_NOISE_RE =
  /\b(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EACCES|EPERM|ENOENT|ENOSPC|ECONNRESET|EPIPE|__vortexShell|restart_member|UPSTREAM_HTTP_ERROR)\b|(?:^|\s)(?:SyntaxError|TypeError|ReferenceError|RangeError|VortexError):|rootPath does not exist|Cannot read propert(?:y|ies) of|Cannot set propert(?:y|ies) of|\bis not a function\b|\bis not defined\b|\bis not iterable\b|\n\s*at\s+/i;
const GENERIC_EN_NOISE_RE =
  /^(?:internal error\.?|fetch failed|unknown error\.?|failed|error|forbidden|unauthorized|not found|unavailable|timeout|busy)$/i;
const COMPLETE_ZH_SENTENCE_RE = /[。！？]$/;
const HAS_HAN_RE = /\p{Script=Han}/u;
const NAMED_CREDENTIAL_RE =
  /(\\"|["']?)\b(access_token|refresh_token|id_token|api_key|apikey|client_secret|app_secret|bot_token|auth_token|token|secret|password|passwd|pwd)\1(\s*[=:]\s*)(?:\\"(?:\\\\.|[^"\\])*\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,&;)}\]]+)/gi;

function formatMissingCapabilityMessage(capability: string, zh: boolean): string {
  const knownZh: Record<string, string> = {
    identities: "「身份」插件",
    groups: "「项目组与秘书」插件",
    gateways: "「模型网关」插件",
    tools: "「工具」插件",
    workspaces: "「工作区」插件",
    market: "「插件与市场」插件",
  };
  const knownEn: Record<string, string> = {
    identities: "the Identities plugin",
    groups: "the Groups & Secretaries plugin",
    gateways: "the Gateway plugin",
    tools: "the Tools plugin",
    workspaces: "the Workspaces plugin",
    market: "the Plugins & Market plugin",
  };
  if (zh) {
    const label = knownZh[capability] ?? "所需系统插件";
    return `尚未安装或启用${label}，当前无法执行此操作。请先前往「插件与市场」安装或启用后再试。`;
  }
  const label = knownEn[capability] ?? "a required plugin";
  return `This action requires ${label}, which is not installed or enabled yet. Install or enable it in Plugins & Market first.`;
}

function readDetailLabel(err: VortexErrorLike, ...keys: string[]): string {
  const details = err.details;
  if (!details) return "";
  for (const key of keys) {
    const val = details[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function readCowPathLabel(err: VortexErrorLike): string {
  const rel = readDetailLabel(err, "relativePath");
  if (rel && rel !== ".") return rel;
  return readDetailLabel(err, "path");
}

function readCowSpecialFileKind(fsCode: string, zh: boolean): string {
  switch (fsCode) {
    case "ERR_FS_CP_FIFO_PIPE":
      return zh ? "命名管道（FIFO）文件" : "named pipe (FIFO)";
    case "ERR_FS_CP_SOCKET":
      return zh ? "Unix 套接字（Socket）文件" : "Unix socket";
    case "ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY":
      return zh ? "指向自身子目录的符号链接" : "symlink pointing into its own subdirectory";
    default:
      return zh ? "不支持普通复制的特殊文件" : "unsupported special file";
  }
}

function readReferencedBy(err: VortexErrorLike): string[] {
  const raw = err.details?.referencedBy;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

function readGatewayModelReferences(err: VortexErrorLike): Array<{ modelId: string; identityId: string; name: string }> {
  const raw = err.details?.references;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ modelId: string; identityId: string; name: string }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const modelId = typeof rec.modelId === "string" ? rec.modelId.trim() : "";
    const identityId = typeof rec.identityId === "string" ? rec.identityId.trim() : "";
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : identityId;
    if (modelId && (identityId || name)) out.push({ modelId, identityId: identityId || name, name });
  }
  return out;
}

function readSecretaryIdentityRefs(
  err: VortexErrorLike,
): Array<{ id: string; name: string; match: "primary" | "fallback" | "both" }> {
  const raw = err.details?.secretaries;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; name: string; match: "primary" | "fallback" | "both" }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
    const match = rec.match === "primary" || rec.match === "fallback" || rec.match === "both" ? rec.match : "primary";
    out.push({ id, name, match });
  }
  return out;
}

function formatSecretaryMatchLabel(match: "primary" | "fallback" | "both", en: boolean): string {
  if (match === "both") return en ? "Primary & fallback" : "主身份与替补";
  if (match === "fallback") return en ? "Fallback" : "替补身份";
  return en ? "Primary" : "主身份";
}

function formatToolTargetLabel(raw: string, en: boolean): string {
  const trimmed = raw.trim();
  if (trimmed.includes("/")) {
    return trimmed
      .split("/")
      .map((part) => formatToolTargetLabel(part, en))
      .join(" / ");
  }
  if (trimmed.startsWith("skill:")) {
    const id = trimmed.slice("skill:".length).trim();
    return en ? `Skill "${id}"` : `Skill「${id}」`;
  }
  if (trimmed.startsWith("mcp:")) {
    const id = trimmed.slice("mcp:".length).trim();
    return en ? `MCP "${id}"` : `MCP「${id}」`;
  }
  if (trimmed.startsWith("combination:")) {
    const id = trimmed.slice("combination:".length).trim();
    return en ? `Combination "${id}"` : `工具组合「${id}」`;
  }
  return en ? `"${trimmed}"` : `「${trimmed}」`;
}

function readToolConflictDetails(err: VortexErrorLike): { target: string; sources: string[] } {
  const target = readDetailLabel(err, "target");
  const rawSources = err.details?.sources;
  const sources = Array.isArray(rawSources)
    ? rawSources
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
    : [];
  return { target, sources };
}

function readToolInUseDetails(err: VortexErrorLike): {
  kind: string;
  id: string;
  users: Array<{ ref: string; label: string; name: string }>;
  combinations: Array<{ id: string; name: string }>;
} {
  const kind = readDetailLabel(err, "kind");
  const id = readDetailLabel(err, "id");
  const users: Array<{ ref: string; label: string; name: string }> = [];
  if (Array.isArray(err.details?.users)) {
    for (const raw of err.details.users) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const ref = typeof rec.ref === "string" ? rec.ref.trim() : "";
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : ref;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      if (name) users.push({ ref, label, name });
    }
  }
  const combinations: Array<{ id: string; name: string }> = [];
  if (Array.isArray(err.details?.combinations)) {
    for (const raw of err.details.combinations) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const cid = typeof rec.id === "string" ? rec.id.trim() : "";
      const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : cid;
      if (cid || name) combinations.push({ id: cid || name, name: name || cid });
    }
  }
  return { kind, id, users, combinations };
}

function localizeToolUserLabel(ref: string, fallback: string, en: boolean): string {
  if (ref.startsWith("identity:")) return en ? "Identity" : "身份";
  if (ref.startsWith("secretary:")) return en ? "Secretary" : "秘书";
  if (ref.startsWith("member:")) return en ? "Group seat" : "项目组席位";
  if (ref.startsWith("template:")) return en ? "Group template" : "项目组模板";
  if (!en && fallback) return fallback;
  return en ? "Consumer" : "使用方";
}

function readGroupIdentitySeats(
  err: VortexErrorLike,
): Array<{ workspaceId: string; groupName: string; memberId: string; memberName: string; match: "primary" | "fallback" | "both" }> {
  const raw = err.details?.seats;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ workspaceId: string; groupName: string; memberId: string; memberName: string; match: "primary" | "fallback" | "both" }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const workspaceId = typeof rec.workspaceId === "string" ? rec.workspaceId.trim() : "";
    const memberId = typeof rec.memberId === "string" ? rec.memberId.trim() : "";
    const groupName = typeof rec.groupName === "string" && rec.groupName.trim() ? rec.groupName.trim() : workspaceId;
    const memberName = typeof rec.memberName === "string" && rec.memberName.trim() ? rec.memberName.trim() : memberId;
    if (!groupName && !memberName) continue;
    const match = rec.match === "primary" || rec.match === "fallback" || rec.match === "both" ? rec.match : "primary";
    out.push({ workspaceId, groupName, memberId, memberName, match });
  }
  return out;
}

function readSecretaryChannelConfirmation(err: VortexErrorLike): {
  secretaryName: string;
  takeoverName: string;
  transfers: string[];
  unbinds: string[];
  chatOnly: string[];
} | null {
  const raw = err.details?.affectedChannels;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const transfers: string[] = [];
  const unbinds: string[] = [];
  const chatOnly: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const accountId = typeof rec.accountId === "string" ? rec.accountId.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const name = label || accountId;
    if (!name) continue;
    if (rec.chatBindingsOnly === true) {
      chatOnly.push(name);
    } else if (typeof rec.reassignedToSecretaryId === "string" && rec.reassignedToSecretaryId.trim()) {
      transfers.push(name);
    } else {
      unbinds.push(name);
    }
  }
  if (transfers.length + unbinds.length + chatOnly.length === 0) return null;
  const rawTakeover = err.details?.takeoverSecretary;
  let takeoverName = "";
  if (rawTakeover && typeof rawTakeover === "object" && !Array.isArray(rawTakeover)) {
    const rec = rawTakeover as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    takeoverName = name || id;
  }
  return {
    secretaryName: readDetailLabel(err, "secretaryName"),
    takeoverName,
    transfers,
    unbinds,
    chatOnly,
  };
}

function formatChannelBucketList(items: readonly string[], zh: boolean): string {
  const listed = items.slice(0, 3).map((a) => (zh ? `「${a}」` : `"${a}"`)).join(zh ? "、" : ", ");
  if (items.length <= 3) return listed;
  return zh ? `${listed} 等 ${items.length} 个` : `${listed} (+${items.length - 3} more)`;
}

function readExportConflicts(err: VortexErrorLike): string[] {
  const raw = err.details?.conflicts;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

export function formatMarketMirrorUrlReason(reason: unknown, zh: boolean): string | undefined {
  if (typeof reason !== "string" || !reason) return undefined;
  if (zh) {
    switch (reason) {
      case "credentials":
        return "镜像地址不可包含账号或密码凭据，请移除网址中的用户名和密码。";
      case "query_or_fragment":
        return "市场镜像地址不可包含查询参数（?）或锚点（#）。";
      case "private_host":
        return "自定义镜像源不支持本机（localhost）或内网私有地址，请填写公网 HTTPS 镜像源。";
      case "invalid_url":
        return "请输入以 https:// 开头的完整有效网址。";
      default:
        return undefined;
    }
  }
  switch (reason) {
    case "credentials":
      return "Mirror URL cannot contain embedded username or password credentials.";
    case "query_or_fragment":
      return "Market mirror URL cannot include query parameters (?) or hash fragments (#).";
    case "private_host":
      return "Custom market mirrors cannot point to localhost or private network addresses — enter a public HTTPS mirror URL.";
    case "invalid_url":
      return "Enter a complete valid URL starting with https://.";
    default:
      return undefined;
  }
}

export function formatDefaultWorkspacesDirReason(reason: unknown, zh: boolean): string | undefined {
  if (typeof reason !== "string" || !reason) return undefined;
  if (zh) {
    switch (reason) {
      case "invalid_path":
        return "请输入有效的目录路径（不能包含换行或控制字符）。";
      case "relative_path":
        return "请输入绝对目录路径（例如 ~/hikoo-workspaces 或 /path/to/dir），不能使用相对路径。";
      case "volume_root":
        return "不能将磁盘或卷根目录设为默认工作区目录，请选择具体子目录。";
      case "protected_path":
        return "该目录与受保护路径（如用户主目录、~/.hikoo、~/.ssh）重叠，请改选其他目录。";
      case "not_directory":
        return "该路径指向已有文件而非文件夹，请重新选择目录。";
      case "broken_symlink":
        return "该路径包含失效的符号链接，请改选有效目录。";
      case "parent_not_writable":
        return "目标目录或其上级父目录无写入权限（只读），请改选可写目录。";
      default:
        return undefined;
    }
  }
  switch (reason) {
    case "invalid_path":
      return "Enter a valid folder path (no line breaks or control characters).";
    case "relative_path":
      return "Enter an absolute folder path (such as ~/hikoo-workspaces or /path/to/dir), not a relative path.";
    case "volume_root":
      return "Cannot use a disk or volume root as the default workspaces folder. Choose a subdirectory instead.";
    case "protected_path":
      return "This path overlaps a protected folder (such as your home root, ~/.hikoo, or ~/.ssh). Choose a different directory.";
    case "not_directory":
      return "Target path points to an existing file rather than a folder. Choose a directory instead.";
    case "broken_symlink":
      return "Target path contains a broken symbolic link. Choose a valid directory.";
    case "parent_not_writable":
      return "The target folder or its parent directory is not writable (read-only). Choose a writable directory instead.";
    default:
      return undefined;
  }
}

const ZH_DETAIL_MESSAGES: Readonly<Record<string, DetailMessageEntry>> = {
  DEFAULT_WORKSPACES_DIR_INVALID: (err) =>
    formatDefaultWorkspacesDirReason(readDetailLabel(err, "reason"), true) ??
    "所选默认工作区目录无效，请选择一个可写的具体子目录。",
  ENTRY_NOT_EXECUTABLE:
    "所选路径无法作为 AI 引擎启动。请选择有效的引擎程序文件（或 macOS 下的 .app 应用），不要选择普通文件夹或无执行权限的文件。",
  HARNESS_ENTRY_RELATIVE:
    "引擎程序路径必须为绝对路径（例如 /usr/local/bin/codex、~/bin/codex 或 /Applications/xxx.app），不能填写相对路径。",
  HARNESS_ENTRY_NOT_FOUND:
    "未找到该路径对应的引擎程序文件，请检查路径拼写或点击「浏览…」重新选择。",
  SKILL_MISSING_ENTRYPOINT:
    "所选目录中未找到 SKILL.md 入口文件，请选择包含 SKILL.md 的有效 Skill 目录。",
  EXPORT_DEST_EXISTS: (err) => {
    const conflicts = readExportConflicts(err);
    if (conflicts.length > 0) {
      const preview = conflicts.slice(0, 5).join("、");
      const suffix = conflicts.length > 5 ? ` 等 ${conflicts.length} 项` : "";
      return `目标目录已存在同名文件或文件夹（${preview}${suffix}），本次未写入任何文件。请更换导出目录或取消勾选冲突项后重试。`;
    }
    return "目标目录已存在同名文件或文件夹，本次未写入任何文件。请更换导出目录或取消勾选冲突项后重试。";
  },
  SANDBOX_WRITE_PATH_MISSING: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `额外允许写入目录「${path}」不存在或不是文件夹，请先确认路径有效后再保存。`
      : "额外允许写入目录不存在或不是文件夹，请先确认路径有效后再保存。";
  },
  SANDBOX_WRITE_PATH_PROTECTED: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `额外允许写入目录「${path}」位于系统或受保护路径（如磁盘根目录、/Volumes、~/.hikoo、~/.ssh），出于安全限制不可加入白名单。`
      : "所选额外允许写入目录位于系统或受保护路径，出于安全限制不可加入白名单。";
  },
  WORKSPACE_FILE_NOT_FOUND: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `原文件「${path}」已不存在（可能已在外部被移动、改名或删除）。请先复制保留当前编辑草稿，再刷新文件树查看最新文件。`
      : "原文件已不存在（可能已在外部被移动、改名或删除）。请先复制保留当前编辑草稿，再刷新文件树查看最新文件。";
  },
  MEMBER_CWD_OUTSIDE_WORKSPACE: (err) => {
    const cwd = readDetailLabel(err, "cwd", "path");
    return cwd
      ? `成员工作目录「${cwd}」超出了当前工作区范围（不能填绝对路径、使用 .. 越界或指向 .hikoo 内部目录），请改为工作区内的相对路径。`
      : "成员工作目录必须是当前工作区内的相对路径（不能填绝对路径、使用 .. 越界或指向 .hikoo 内部目录）。";
  },
  GATEWAY_FORBIDDEN_HEADER: (err) => {
    const header = readDetailLabel(err, "header");
    return header
      ? `请求头「${header}」属于系统保留或禁用请求头，不可在网关配置中覆盖，请移除后再保存。`
      : "包含系统保留或禁用的请求头，不可在网关配置中覆盖，请移除后再保存。";
  },
  GATEWAY_DUPLICATE_VIRTUAL_MODEL: (err) => {
    const modelId = readDetailLabel(err, "modelId", "id");
    return modelId
      ? `虚拟模型标识「${modelId}」在当前模型组中重复出现，请确保每个对外虚拟模型名称唯一。`
      : "当前模型组存在重名的虚拟模型标识，请修改为唯一名称后再保存。";
  },
  MCP_COMMAND_NOT_FOUND: (err) => {
    const cmd = readDetailLabel(err, "command");
    return cmd
      ? `找不到该 MCP 可执行命令「${cmd}」，请检查命令名称或改填完整绝对路径。`
      : "找不到该 MCP 可执行命令，请检查命令名称或改填完整绝对路径。";
  },
  MCP_PREVIEW_INVALID_COMMAND:
    "无法解析该 MCP 启动命令，请将可执行程序路径与启动参数分开填写后重试。",
  PUBLISHER_RESERVED_PREFIX:
    "hikoo.* 与 community.* 为平台保留前缀，不可手动登记自定义信任公钥。",
  PUBLISHER_INVALID_PEM:
    "公钥格式无效，请粘贴完整的 PEM 公钥内容（以 -----BEGIN PUBLIC KEY----- 开头）。",
  INVALID_AVATAR_URI:
    "头像地址格式无效：请上传本地图片、填写 https:// 图片链接（不可包含账号密码），或使用不超过 64 KB 的 PNG/JPEG/WebP 图片数据。",
  INVALID_PROXY_ROUTE_PATTERN: (err) => {
    const pattern = readDetailLabel(err, "pattern");
    const ruleName = readDetailLabel(err, "ruleName");
    if (ruleName && pattern) {
      return `路由规则「${ruleName}」包含无效的目标域名或 IP/CIDR 条目「${pattern}」，请填写纯域名（如 api.example.com）、通配符域名（*.example.com）或 IP/CIDR，不要包含协议头或空格。`;
    }
    if (pattern) {
      return `目标域名或 IP/CIDR 条目「${pattern}」格式无效，请填写纯域名（如 api.example.com）、通配符域名（*.example.com）或 IP/CIDR，不要包含协议头或空格。`;
    }
    return "路由规则包含无效的目标域名或 IP/CIDR 条目，请填写纯域名、通配符域名（*.example.com）或 IP/CIDR。";
  },
  MARKET_MIRROR_URL_INVALID: (err) =>
    formatMarketMirrorUrlReason(readDetailLabel(err, "reason"), true) ??
    "市场镜像地址无效，请填写公网 https:// 根地址（不含凭据、查询参数或内网地址）。",
  WORKSPACE_NOT_FOUND: (err) =>
    WORKSPACE_MISMATCH_RE.test(err.message ?? "")
      ? "所选工作区目录与登记记录不一致（缺少或损坏 .hikoo/workspace.json），请前往「工作区」重新登记或修复该工作区后再试。"
      : "未找到对应工作区，可能已被移除，请刷新后重选。",
  LOGIN_REQUIRED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName");
    const isShare =
      err.details?.shareLogin === true ||
      err.details?.operation === "share" ||
      /sharing credentials/i.test(err.message ?? "");
    if (isShare) {
      const target = engine || "所选 AI 引擎";
      return `无法共享 ${target} 的登录状态，因为它在本机还没登录。请先在 ${target} 中完成登录，再回到「身份」重试。`;
    }
    if (engine) {
      return `${engine} 尚未完成登录认证，请先在 ${engine} 中完成登录，或前往「身份」检查登录后再试。`;
    }
    return "当前身份尚未完成登录认证，请先前往「身份」完成登录后再试。";
  },
  HARNESS_UNAVAILABLE: "所选 AI 引擎当前不可用，请前往「身份」检查可执行路径与状态后再试。",
  HARNESS_UNCONFIGURED: "该身份尚未配置 AI 引擎（待配置），请先前往「身份」为其绑定本机 AI 引擎后再试。",
  ADAPTER_MCP_UNSUPPORTED: (err) => {
    const engine = formatTargetDisplayLabel(
      readDetailLabel(err, "targetId"),
      readDetailLabel(err, "engineName", "targetName", "harnessName"),
    );
    return engine
      ? `${engine} 当前不支持挂载 MCP 工具（包含群聊等宿主工具），因此无法启动需要 MCP 的会话；无 MCP 的独立会话仍可正常使用。`
      : "当前所选 AI 引擎不支持挂载 MCP 工具（包含群聊等宿主工具），因此无法启动需要 MCP 的会话；无 MCP 的独立会话仍可正常使用。";
  },
  TUI_MCP_UNSUPPORTED: (err) => {
    const engine = formatTargetDisplayLabel(
      readDetailLabel(err, "targetId"),
      readDetailLabel(err, "engineName", "targetName", "harnessName"),
    );
    return engine
      ? `${engine} 隔离终端当前不支持挂载 MCP 工具（包含宿主工具），请移除 MCP 配置或改用支持 MCP 的 AI 引擎。`
      : "当前隔离终端不支持挂载 MCP 工具（包含宿主工具），请移除 MCP 配置或改用支持 MCP 的 AI 引擎。";
  },
  HARNESS_PATH_MISMATCH: (err) => {
    const actual = typeof err.details?.actualResolvedEntry === "string" && err.details.actualResolvedEntry.trim() ? err.details.actualResolvedEntry : "";
    const expected = typeof err.details?.expectedResolvedEntry === "string" && err.details.expectedResolvedEntry.trim() ? err.details.expectedResolvedEntry : "";
    return actual && expected
      ? `程序实际解析位置（${actual}）与扫描时看到的（${expected}）不一致，为安全起见未保存也未信任。请点「重新扫描」核对后再试。`
      : "程序实际解析位置与预期不一致，为安全起见未保存也未信任。请重新扫描核对后再试。";
  },
  GATEWAY_PROVIDER_UNAVAILABLE: "所选模型网关服务暂不可用，请前往「网关」检查网关配置与网络状态。",
  TOOLING_PROVIDER_UNAVAILABLE: "工具配置服务暂不可用（请确认官方「工具」插件已启用并更新至最新版本）。",
  HARNESS_ASSET_READONLY: "该工具为本机 AI 引擎原生软链资产，在 Hikoo 中为只读，请前往来源引擎编辑。",
  COMBINATION_CONFLICT: "工具组合在别处刚被修改过，请重新加载最新内容后再保存。",
  SKILL_CONTENT_CONFLICT: "Skill 正文已在别处更新，请核对最新内容后再保存。",
  UNRECOGNIZED_MCP_CREDENTIAL_KEY: "存在未声明的 MCP 密钥键名，请核对环境变量或请求头配置后再保存。",
  INVALID_MCP_CWD: "工作目录必须是有效的绝对路径（例如 /path/to/dir 或 ~/path/to/dir）。",
  LOCATION_REMOVED: "目标目录或工作区位置已不存在，请核对目录路径或重新登记。",
  ACCOUNT_NOT_FOUND: "身份没能保存，选中的官方账号已失效或被删除。请刷新账号列表，重新选择一个可用账号后再保存。",
  ACCOUNT_TARGET_MISMATCH: "身份没能保存，当前选中的账号不属于所选 AI 引擎。请重新选择该引擎下的账号后再保存。",
  ID_EXISTS: (err) => {
    const id = readDetailLabel(err, "id");
    return id
      ? `身份没能保存，ID「${id}」已被使用。请换一个 ID 再保存。`
      : "身份没能保存，该 ID 已被使用。请换一个 ID 再保存。";
  },
  ACCOUNT_IN_USE: "该账号正被其他身份或会话使用，请先解除关联或停止相关会话后再操作。",
  ISOLATED_PROFILE_INVALID:
    "无法启动隔离登录：账号凭据目录无效或与本机原生配置目录冲突，请重新创建托管账号或检查数据目录权限。",
  LOGIN_FAILED: "登录失败，请检查网络连接、客户端状态或切换其他登录方式后重试。",
  SESSION_RECORD_MISSING: "原会话记录已缺失或未建立，请重新启动会话或换代开启新会话。",
  MACOS_PERMISSION_DENIED:
    "消息没发出，Hikoo 缺少 macOS 桌面控制权限。请打开「系统设置 → 隐私与安全性」，在「辅助功能」和「自动化」中勾选允许 Hikoo，完成后再重发。",
  CLI_UNSUPPORTED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "所选 AI 引擎";
    return `${engine} 启动失败，当前选中的程序版本与 Hikoo 不兼容。请升级 ${engine}，或在「身份」重新选择可用程序路径。`;
  },
  DELIVERY_UNVERIFIED: (err) => {
    const target = readDetailLabel(err, "memberName", "engineName", "targetName") || "对应 AI 引擎";
    return `消息可能已发给 ${target}，但 Hikoo 没收到确认。请先打开对应会话看一眼，确认没收到再重发。`;
  },
  STREAM_INTERRUPTED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "所选 AI 引擎";
    return `${engine} 的回复意外中断了。请先打开对应会话看看内容是否已生成，再决定是否重试。`;
  },
  MODEL_REQUIRED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName");
    return engine
      ? `消息没发出，因为 ${engine} 客户端里还没有选择可用模型。请先打开 ${engine} 选好模型，再回来重发。`
      : "消息没发出，还没有选择可用模型。请先选择可用模型后再试。";
  },
  PROCESS_EXITED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "AI 引擎";
    return `${engine} 客户端意外退出了。请重新打开 ${engine} 并检查其状态后再试。`;
  },
  REPLY_UNVERIFIED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "对应 AI 引擎";
    return `暂时无法确认 ${engine} 是否已经回复。请打开 ${engine} 客户端查看对应会话，确认情况后再决定是否重发。`;
  },
  PLUGIN_DIGEST_MISMATCH:
    "插件未安装，安装包文件可能损坏或与发布签名不匹配。请重新下载后再试；如仍失败，请联系插件作者。",
  PLUGIN_SIGNATURE_INVALID:
    "插件未安装，安装包文件可能损坏或与发布签名不匹配。请重新下载后再试；如仍失败，请联系插件作者。",
  PLUGIN_PUBLISHER_UNTRUSTED:
    "插件未安装，尚未信任该发布者的公钥。请先在「发布者公钥管理」中导入并信任公钥后再试。",
  PLUGIN_DOWNGRADE_BLOCKED:
    "安装接口不允许直接覆盖为更旧版本。请关闭抽屉并在插件主列表中展开历史版本执行「回滚」。",
  VAULT_MASTER_KEY_INVALID:
    "无法读取本机保存的密钥，密钥文件已损坏。请不要删除现有数据目录，建议从备份恢复或联系支持。",
  SECRET_REQUIRED: "无法完成连接，因为还没有填写所需密钥。请到对应服务设置中补全密钥后再试。",
  API_KEY_MISSING: "无法完成连接，因为还没有填写所需密钥。请到对应服务设置中补全密钥后再试。",
  GATEWAY_KEY_MISSING: "该模型网关尚未配置 API 密钥，请前往桌面壳「设置 → 凭据与授权」或网关设置录入密钥后再试。",
  GATEWAY_GROUP_NO_READY_ROUTE: (err) => {
    const modelId = readDetailLabel(err, "modelId");
    return modelId
      ? `公开虚拟模型「${modelId}」已无可用启用路线，请至少启用一条有效路线，或取消勾选「对外展示」下架该模型。`
      : "模型组中存在已对外展示但无可用启用路线的虚拟模型，请先恢复至少一条有效路线或下架该模型。";
  },
  GATEWAY_IN_USE: (err) => {
    const modelRefs = readGatewayModelReferences(err);
    if (modelRefs.length > 0) {
      const models = [...new Set(modelRefs.map((r) => r.modelId))].join("、");
      const identities = [...new Set(modelRefs.map((r) => r.name))].join("、");
      return `无法保存：公开模型「${models}」仍被身份「${identities}」直接绑定，请先前往「身份」为相关身份改绑其他模型后再重试。`;
    }
    const refs = readReferencedBy(err);
    return refs.length > 0
      ? `该供应商正被模型组「${refs.join("、")}」引用，无法卸载或删除。请先前往「模型组」移除该路线后再重试。`
      : "该供应商正被模型组引用，无法卸载或删除。请先前往「模型组」移除对应路线后再重试。";
  },
  SECRETARY_IDENTITY_IN_USE: (err) => {
    const refs = readSecretaryIdentityRefs(err);
    if (refs.length > 0) {
      const list = refs
        .map((s) => `「${s.name}」（${formatSecretaryMatchLabel(s.match, false)}）`)
        .join("、");
      return `无法卸载该身份：秘书 ${list} 正在使用此身份。请先前往「我的秘书」改绑其他身份后再重试卸载。`;
    }
    return "无法卸载该身份：仍有秘书正在使用此身份。请先前往「我的秘书」为相关秘书改绑其他身份后再重试。";
  },
  GROUP_IDENTITY_IN_USE: (err) => {
    const seats = readGroupIdentitySeats(err);
    if (seats.length > 0) {
      const list = seats
        .map((s) => `「${s.groupName}」· ${s.memberName}（${formatSecretaryMatchLabel(s.match, false)}）`)
        .join("、");
      return `无法卸载该身份：项目组席位${list}正在使用此身份。请先前往「项目组」为相关席位改绑其他身份后再重试卸载。`;
    }
    return "无法卸载该身份：仍有项目组席位正在使用此身份。请先前往「项目组」改绑相关席位后再重试。";
  },
  TOOL_IN_USE: (err) => {
    const { kind, users, combinations } = readToolInUseDetails(err);
    const subject = kind === "skill" ? "该 Skill" : kind === "mcp" ? "该 MCP" : "该工具";
    const parts: string[] = [];
    if (combinations.length > 0) {
      parts.push(`工具组合${combinations.map((c) => `「${c.name}」`).join("、")}`);
    }
    if (users.length > 0) {
      parts.push(
        `使用方${users.map((u) => `${localizeToolUserLabel(u.ref, u.label, false)}「${u.name}」`).join("、")}`,
      );
    }
    return parts.length > 0
      ? `无法卸载${subject}：仍被${parts.join("和")}引用。请先解除相关引用后再重试卸载。`
      : `无法卸载${subject}：仍有使用方或工具组合引用它。请先解除引用后再重试。`;
  },
  TOOL_CONFLICT: (err) => {
    const { target, sources } = readToolConflictDetails(err);
    if (target) {
      const targetLabel = formatToolTargetLabel(target, false);
      const targetSep = /^[A-Za-z0-9]/.test(targetLabel) ? " " : "";
      if (sources.length > 0) {
        const sourceLabels = sources.map((source) => formatToolTargetLabel(source, false)).join("、");
        return `无法保存：${sourceLabels}共用同一目标标识${targetSep}${targetLabel}且内容不同。请取消勾选其中一项或调整工具标识后再保存。`;
      }
      return `无法保存：目标标识${targetSep}${targetLabel}存在多个内容不同的来源。请取消勾选冲突项或调整工具标识后再保存。`;
    }
    return "无法保存：所选工具中存在共用同一目标标识且内容不同的冲突项，请取消勾选其中一项或调整工具标识后再保存。";
  },
  SECRETARY_CHANNEL_CONFIRMATION_REQUIRED: (err) => {
    const info = readSecretaryChannelConfirmation(err);
    if (info) {
      const subject = info.secretaryName ? `秘书「${info.secretaryName}」` : "该秘书";
      const parts: string[] = [];
      if (info.transfers.length > 0) {
        parts.push(
          info.takeoverName
            ? `${formatChannelBucketList(info.transfers, true)}将转交由「${info.takeoverName}」接管`
            : `${formatChannelBucketList(info.transfers, true)}将转交其他秘书接管`,
        );
      }
      if (info.unbinds.length > 0) {
        parts.push(`${formatChannelBucketList(info.unbinds, true)}将解除绑定并转为未绑定状态`);
      }
      if (info.chatOnly.length > 0) {
        parts.push(`${formatChannelBucketList(info.chatOnly, true)}仅清理会话级绑定（账号归属不变）`);
      }
      return `${subject}涉及外部渠道变更（${parts.join("；")}）。请关闭弹窗并在页面内逐项核对确认，或先前往外部渠道处理绑定。`;
    }
    return "该秘书仍关联外部渠道绑定，请先核对受影响账号及真实去向后再确认卸载。";
  },
  CHIEF_SECRETARY_HANDOFF_REQUIRED:
    "当前秘书是「秘书长」，无法直接卸载或删除。请先在「我的秘书」将秘书长移交给其他秘书后再试。",
  GATEWAY_KEY_DESTINATION_CHANGED:
    "该网关的端点地址、协议或密钥引用已变更，旧密钥已停用。请前往桌面壳「设置 → 凭据与授权」核对地址并重新录入密钥。",
  BINARY_CONFLICT: (err) => {
    const name = readDetailLabel(err, "name", "file", "path");
    return name
      ? `Skill 没能更新，因为新版和本机目录里都有名为「${name}」的文件且格式不同。请先将本机的这个文件改名或移出 Skill 目录，再重新更新。`
      : "Skill 没能更新，因为新版和本机目录里有同名文件且格式不同。请先将本机冲突文件改名或移出 Skill 目录，再重新更新。";
  },
  PROTOCOL_INCOMPATIBLE:
    "检测到旧版 Hikoo 后台服务仍在运行，与当前版本不兼容。请先在系统托盘选择「退出 Hikoo 与后台服务」，再重新打开 Hikoo。",
  REMOTE_SECRET_REVEAL_DISABLED:
    "该运行环境已关闭远程读取明文密钥策略。如需查看明文，请在目标运行环境本机开启「允许已配对远程端查看明文密钥」。",
  MOBILE_DEVICE_REVOKED:
    "此操作端已被目标运行环境解除绑定，请重新扫码或粘贴配对码。",
  MOBILE_GATEWAY_DISABLED:
    "本机尚未开启远程接入总开关，无法建立反向授权。请先前往「设置 → 远程接入」开启后再试。",
  REMOTE_MUTUAL_NOT_OFFERED:
    "该配对码仅授予单向访问权限，未允许反向授权。如需双向互连，请让对方勾选允许双向互连后重新生成配对码。",
  REMOTE_MUTUAL_SELF_PAIR:
    "不能与当前本机运行环境进行自我配对，请粘贴另一台设备的配对码。",
  DAEMON_DISCOVERY_INVALID:
    "Hikoo 后台服务的本地运行文件已损坏（可能是上次异常退出导致）。请重新打开 Hikoo 尝试自动恢复；如仍失败，请彻底退出后重试。",
  DAEMON_START_FAILED:
    "Hikoo 后台服务未能启动。请彻底退出后重新打开 Hikoo；如果仍打不开，请查看日志目录中的启动日志。",
  DAEMON_STOPPED: "Hikoo 后台服务未运行。请重新打开 Hikoo 后重试。",
  TERMINAL_CWD_NOT_FOUND: "终端没能打开，因为当前工作目录已不存在。请重新选择有效目录后再开终端。",
  TERMINAL_START_FAILED: "终端启动失败，未能拉起系统命令行。请重试，或在「设置」中检查默认终端配置。",
  TERMINAL_PLATFORM_UNSUPPORTED: "当前 Windows 环境无法启动内置终端，请改用外部终端（Windows Terminal / PowerShell）打开。",
  WORKSPACE_SANDBOX_UNAVAILABLE: (err) => {
    const reason = readDetailLabel(err, "reason");
    return reason
      ? `当前系统暂不支持系统级目录写锁定（${reason}）。请取消勾选“限制仅可写入当前目录”后再试。`
      : "当前系统暂不支持系统级目录写锁定；Hikoo 仍会配置本机代理与独立临时目录（不阻止程序绕过代理直接联网），并在支持时自动清理残留子进程。请取消勾选“限制仅可写入当前目录”后再试。";
  },
  SHELL_BRIDGE_UNAVAILABLE: "页面暂时无法连接 Hikoo 后台服务。请重新打开页面或重启 Hikoo。",
  COW_COPY_SPECIAL_FILE: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const kind = readCowSpecialFileKind(fsCode, true);
    const target = readCowPathLabel(err);
    const where = target ? `「${target}」` : "";
    return `复制工作区失败：源目录包含${kind}${where}，无法通过普通复制克隆。请移除该文件、将工作区存放位置切到同卷以启用零拷贝，或改用「直接原地修改」。`;
  },
  COW_COPY_PERMISSION_DENIED: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const target = readCowPathLabel(err);
    const where = target ? `（${target}）` : "";
    if (fsCode === "EROFS") {
      return `复制工作区失败：目标存放卷为只读文件系统${where}，无法写入工作区副本。请更换到可写的存放目录后重试。`;
    }
    return `复制工作区失败：没有权限读取源目录或写入目标目录${where}。请检查文件与目录权限后重试。`;
  },
  COW_COPY_NO_SPACE: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const target = readCowPathLabel(err);
    const where = target ? `（${target}）` : "";
    const reason = fsCode === "EDQUOT" ? "目标磁盘配额已满" : "目标磁盘可用空间不足";
    return `复制工作区失败：${reason}${where}。跨卷普通复制需要双倍空间，请清理磁盘空间，或将工作区切到源目录同卷以启用零拷贝。`;
  },
  COW_COPY_FAILED: (err) => {
    const target = readCowPathLabel(err);
    const fsCode = readDetailLabel(err, "fsCode");
    const detail = [target, fsCode].filter(Boolean).join(" · ");
    return detail
      ? `复制工作区文件失败（${detail}）。请检查源目录与目标存放目录是否完整可访问后重试。`
      : "复制工作区文件失败。请检查源目录与目标存放目录是否完整可访问后重试。";
  },
  OPEN_PATH_UNAVAILABLE:
    "当前环境暂不支持调用系统默认应用打开该文件，请在文件管理器中手动查看。",
  REVEAL_UNAVAILABLE:
    "当前环境暂不支持在文件管理器中定位该文件。",
  UNSAFE_OPEN_BLOCKED:
    "出于安全保护，禁止直接用系统默认应用打开可执行程序、脚本或无后缀文件，请在文件管理器中查看。",
  LOCAL_FILE_PROTECTED:
    "受保护目录中的文件、敏感文件或符号链接无法直接播放、打开或在文件管理器中定位。",
};

const EN_DETAIL_MESSAGES: Readonly<Record<string, DetailMessageEntry>> = {
  DEFAULT_WORKSPACES_DIR_INVALID: (err) =>
    formatDefaultWorkspacesDirReason(readDetailLabel(err, "reason"), false) ??
    "Selected default workspaces folder is invalid. Choose a writable subdirectory.",
  ENTRY_NOT_EXECUTABLE:
    "Selected path cannot be launched as an AI engine. Choose a valid executable program (or a supported macOS .app bundle), not a regular folder or non-executable file.",
  HARNESS_ENTRY_RELATIVE:
    "The AI engine executable path must be an absolute path (for example /usr/local/bin/codex, ~/bin/codex, or /Applications/xxx.app), not a relative path.",
  HARNESS_ENTRY_NOT_FOUND:
    "No AI engine executable was found at this path. Verify the path or click Browse to pick an existing file.",
  SKILL_MISSING_ENTRYPOINT:
    "No SKILL.md entrypoint file was found in the selected directory. Choose a valid Skill folder containing SKILL.md.",
  EXPORT_DEST_EXISTS: (err) => {
    const conflicts = readExportConflicts(err);
    if (conflicts.length > 0) {
      const preview = conflicts.slice(0, 5).join(", ");
      const suffix = conflicts.length > 5 ? ` (+${conflicts.length - 5} more)` : "";
      return `Destination folder already contains conflicting file(s) or folder(s): ${preview}${suffix}. No files were written. Choose another destination or uncheck the conflicting entries.`;
    }
    return "Destination folder already contains conflicting file(s) or folder(s). No files were written. Choose another destination or uncheck the conflicting entries.";
  },
  SANDBOX_WRITE_PATH_MISSING: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `Extra writable directory "${path}" does not exist or is not a folder. Verify the path and try again.`
      : "Extra writable directory does not exist or is not a folder. Verify the path and try again.";
  },
  SANDBOX_WRITE_PATH_PROTECTED: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `Extra writable directory "${path}" overlaps a protected system or private path (such as a volume root, /Volumes, ~/.hikoo, or ~/.ssh) and cannot be allowlisted.`
      : "Selected extra writable directory overlaps a protected system or private path and cannot be allowlisted.";
  },
  WORKSPACE_FILE_NOT_FOUND: (err) => {
    const path = readDetailLabel(err, "path");
    return path
      ? `Original file "${path}" no longer exists (it may have been moved, renamed, or deleted externally). Copy your draft first, then refresh the file tree.`
      : "Original file no longer exists (it may have been moved, renamed, or deleted externally). Copy your draft first, then refresh the file tree.";
  },
  MEMBER_CWD_OUTSIDE_WORKSPACE: (err) => {
    const cwd = readDetailLabel(err, "cwd", "path");
    return cwd
      ? `Member working directory "${cwd}" must stay inside the workspace (use a relative path without ".." escape or .hikoo internal directories).`
      : "Member working directory must be a relative path inside the workspace (no absolute paths, \"..\" escape, or .hikoo directories).";
  },
  GATEWAY_FORBIDDEN_HEADER: (err) => {
    const header = readDetailLabel(err, "header");
    return header
      ? `Header "${header}" is reserved or forbidden and cannot be overridden in gateway settings. Remove it and try again.`
      : "A reserved or forbidden header cannot be overridden in gateway settings. Remove it and try again.";
  },
  GATEWAY_DUPLICATE_VIRTUAL_MODEL: (err) => {
    const modelId = readDetailLabel(err, "modelId", "id");
    return modelId
      ? `Virtual model ID "${modelId}" is duplicated in this model group. Use a unique ID for each exposed virtual model.`
      : "Duplicate virtual model ID found in this model group. Use unique IDs and try again.";
  },
  MCP_COMMAND_NOT_FOUND: (err) => {
    const cmd = readDetailLabel(err, "command");
    return cmd
      ? `Could not find executable command "${cmd}". Verify the command name or enter a full absolute path.`
      : "Could not find the MCP executable command. Verify the command name or enter a full absolute path.";
  },
  MCP_PREVIEW_INVALID_COMMAND:
    "Could not parse this MCP command. Enter only the executable in Command and place flags in Arguments.",
  PUBLISHER_RESERVED_PREFIX:
    "The hikoo.* and community.* prefixes are reserved by the platform and cannot be registered manually.",
  PUBLISHER_INVALID_PEM:
    "Invalid public key format. Paste a complete PEM public key starting with -----BEGIN PUBLIC KEY-----.",
  INVALID_AVATAR_URI:
    "Invalid avatar URI. Upload a local image, enter an https:// image URL (without embedded credentials), or use a PNG/JPEG/WebP data URI up to 64 KB.",
  INVALID_PROXY_ROUTE_PATTERN: (err) => {
    const pattern = readDetailLabel(err, "pattern");
    const ruleName = readDetailLabel(err, "ruleName");
    if (ruleName && pattern) {
      return `Routing rule "${ruleName}" contains an invalid target domain or IP/CIDR entry ("${pattern}"). Enter a plain hostname (e.g. api.example.com), wildcard (*.example.com), or IP/CIDR without protocols or spaces.`;
    }
    if (pattern) {
      return `Invalid routing target domain or IP/CIDR entry ("${pattern}"). Enter a plain hostname (e.g. api.example.com), wildcard (*.example.com), or IP/CIDR without protocols or spaces.`;
    }
    return "Routing rule contains an invalid target domain or IP/CIDR entry. Enter a plain hostname, wildcard (*.example.com), or IP/CIDR.";
  },
  MARKET_MIRROR_URL_INVALID: (err) =>
    formatMarketMirrorUrlReason(readDetailLabel(err, "reason"), false) ??
    "Invalid market mirror URL. Enter a public https:// base URL without credentials, query parameters, or private hosts.",
  MARKET_CATALOG_FETCH_FAILED:
    "Failed to fetch the market catalog. Check your network connection or catalog source and try again.",
  MARKET_CATALOG_INCOMPATIBLE:
    "The market catalog format is incompatible with this version of Hikoo. Upgrade Hikoo and try again.",
  MARKET_CATALOG_INVALID:
    "Market catalog verification failed. Refresh or upgrade Hikoo and try again.",
  WORKSPACE_NOT_FOUND: (err) =>
    WORKSPACE_MISMATCH_RE.test(err.message ?? "")
      ? "The selected workspace directory does not match its registration (missing or invalid .hikoo/workspace.json). Re-register or repair it in Workspaces and try again."
      : "Workspace not found — it may have been removed. Refresh and choose another workspace.",
  LOGIN_REQUIRED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName");
    const isShare =
      err.details?.shareLogin === true ||
      err.details?.operation === "share" ||
      /sharing credentials/i.test(err.message ?? "");
    if (isShare) {
      const target = engine || "the selected AI engine";
      return `Cannot share login state for ${target} because it is not signed in locally. Sign in to ${target} first, then retry in Identities.`;
    }
    if (engine) {
      return `${engine} requires sign-in before continuing. Sign in to ${engine} or in Identities and try again.`;
    }
    return "Authentication is required for this identity. Sign in from Identities and try again.";
  },
  HARNESS_UNAVAILABLE: "The selected AI engine is currently unavailable. Check its executable path and status in Identities.",
  HARNESS_UNCONFIGURED: "This identity does not have an AI engine configured yet. Configure an engine in Identities first.",
  ADAPTER_MCP_UNSUPPORTED: (err) => {
    const engine = formatTargetDisplayLabel(
      readDetailLabel(err, "targetId"),
      readDetailLabel(err, "engineName", "targetName", "harnessName"),
    );
    return engine
      ? `${engine} does not support MCP tools (including host tools such as group chat), so sessions requiring MCP cannot start; standalone sessions without MCP still work.`
      : "The selected AI engine does not support MCP tools (including host tools such as group chat), so sessions requiring MCP cannot start; standalone sessions without MCP still work.";
  },
  TUI_MCP_UNSUPPORTED: (err) => {
    const engine = formatTargetDisplayLabel(
      readDetailLabel(err, "targetId"),
      readDetailLabel(err, "engineName", "targetName", "harnessName"),
    );
    return engine
      ? `${engine} isolated terminal does not support MCP tools (including host tools). Remove MCP configuration or choose an engine that supports MCP.`
      : "This isolated terminal does not support MCP tools (including host tools). Remove MCP configuration or choose an engine that supports MCP.";
  },
  HARNESS_PATH_MISMATCH: (err) => {
    const actual = typeof err.details?.actualResolvedEntry === "string" && err.details.actualResolvedEntry.trim() ? err.details.actualResolvedEntry : "";
    const expected = typeof err.details?.expectedResolvedEntry === "string" && err.details.expectedResolvedEntry.trim() ? err.details.expectedResolvedEntry : "";
    return actual && expected
      ? `Resolved executable path (${actual}) does not match the scanned path (${expected}), so it was neither saved nor trusted. Click Rescan and try again.`
      : "Resolved executable path does not match the expected path, so it was neither saved nor trusted. Rescan and try again.";
  },
  GATEWAY_PROVIDER_UNAVAILABLE: "The selected model gateway is currently unavailable. Check gateway settings and connectivity.",
  TOOLING_PROVIDER_UNAVAILABLE: "Inline tool configuration is currently unavailable. Make sure the official Tools plugin is enabled and up to date.",
  HARNESS_ASSET_READONLY: "This tool is a read-only native asset linked from a local AI engine. Edit it in its source engine instead.",
  COMBINATION_CONFLICT: "This tool combination was modified elsewhere. Reload the latest version and save again.",
  SKILL_CONTENT_CONFLICT: "This Skill's content was updated elsewhere. Review the latest content before saving.",
  UNRECOGNIZED_MCP_CREDENTIAL_KEY: "One or more credential keys are not declared in this MCP configuration. Check the keys and try again.",
  INVALID_MCP_CWD: "Working directory must be a valid absolute path (for example /path/to/dir or ~/path/to/dir).",
  LOCATION_REMOVED: "The target directory or workspace location no longer exists. Verify the path or re-register it.",
  ACCOUNT_NOT_FOUND: "Could not save identity because the selected official account is no longer available. Refresh accounts and select another one.",
  ACCOUNT_TARGET_MISMATCH: "Could not save identity because the selected account does not belong to the chosen AI engine. Pick an account for that engine and try again.",
  ID_EXISTS: (err) => {
    const id = readDetailLabel(err, "id");
    return id
      ? `Could not save identity because ID "${id}" is already in use. Choose another ID and try again.`
      : "Could not save identity because this ID is already in use. Choose another ID and try again.";
  },
  ACCOUNT_IN_USE: "This account is still referenced by another identity or active session. Unbind or stop it first.",
  ISOLATED_PROFILE_INVALID:
    "Could not start isolated sign-in: the account profile directory is invalid or conflicts with your native config directory. Recreate the managed account or check directory permissions.",
  LOGIN_FAILED: "Sign-in failed. Check your network, client status, or try another sign-in method.",
  SESSION_RECORD_MISSING: "The previous session record is missing. Restart or rotate to a new session.",
  MACOS_PERMISSION_DENIED:
    "Message was not sent because Hikoo lacks macOS desktop control permissions. Open System Settings → Privacy & Security, enable Hikoo under Accessibility and Automation, then try again.",
  CLI_UNSUPPORTED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "The selected AI engine";
    return `${engine} failed to start because the selected binary version is incompatible with Hikoo. Upgrade ${engine} or choose another executable path in Identities.`;
  },
  DELIVERY_UNVERIFIED: (err) => {
    const target = readDetailLabel(err, "memberName", "engineName", "targetName") || "the AI engine";
    return `Your message may have reached ${target}, but Hikoo did not receive confirmation. Check the conversation first before resending.`;
  },
  STREAM_INTERRUPTED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "The AI engine";
    return `${engine}'s reply was interrupted unexpectedly. Check the conversation to see whether the response was generated before retrying.`;
  },
  MODEL_REQUIRED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName");
    return engine
      ? `Message was not sent because no model is selected in ${engine}. Open ${engine}, choose a model, and resend.`
      : "Message was not sent because no model is selected. Choose a model and try again.";
  },
  PROCESS_EXITED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "The AI engine";
    return `${engine} exited unexpectedly. Reopen ${engine}, check its status, and try again.`;
  },
  REPLY_UNVERIFIED: (err) => {
    const engine = readDetailLabel(err, "engineName", "targetName", "harnessName") || "the AI engine";
    return `Could not confirm whether ${engine} replied. Open ${engine} to check the conversation before resending.`;
  },
  PLUGIN_DIGEST_MISMATCH:
    "Plugin was not installed because the archive may be corrupted or does not match its release signature. Download it again or contact the publisher.",
  PLUGIN_SIGNATURE_INVALID:
    "Plugin was not installed because the archive may be corrupted or does not match its release signature. Download it again or contact the publisher.",
  PLUGIN_PUBLISHER_UNTRUSTED:
    "Plugin was not installed because its publisher key is not trusted yet. Trust the publisher key first and try again.",
  PLUGIN_DOWNGRADE_BLOCKED:
    "Install does not allow downgrading directly. Close this drawer and use Rollback from the plugin list instead.",
  VAULT_MASTER_KEY_INVALID:
    "Cannot read locally stored secrets because the vault key file is corrupted. Do not delete your data directory; restore from backup or contact support.",
  SECRET_REQUIRED: "Cannot connect because a required secret or API key is missing. Add it in settings and try again.",
  API_KEY_MISSING: "Cannot connect because a required secret or API key is missing. Add it in settings and try again.",
  GATEWAY_KEY_MISSING: "API key is not configured for this gateway. Add it in Desktop Settings → Credentials & Approvals and try again.",
  GATEWAY_GROUP_NO_READY_ROUTE: (err) => {
    const modelId = readDetailLabel(err, "modelId");
    return modelId
      ? `Exposed virtual model "${modelId}" has no enabled routes. Enable at least one route or uncheck "Expose" to unlist it.`
      : "This model group has an exposed virtual model with no enabled routes. Enable at least one route or unlist that model first.";
  },
  GATEWAY_IN_USE: (err) => {
    const modelRefs = readGatewayModelReferences(err);
    if (modelRefs.length > 0) {
      const models = [...new Set(modelRefs.map((r) => r.modelId))];
      const identities = [...new Set(modelRefs.map((r) => r.name))];
      const modelNoun = models.length === 1 ? "public model" : "public models";
      const verb = models.length === 1 ? "is" : "are";
      const idNoun = identities.length === 1 ? "identity" : "identities";
      const pronoun = identities.length === 1 ? "it" : "them";
      return `Cannot save: ${modelNoun} "${models.join(", ")}" ${verb} still directly bound by ${idNoun} ${identities.join(", ")}. Rebind ${pronoun} in Identities first, then try again.`;
    }
    const refs = readReferencedBy(err);
    return refs.length > 0
      ? `This provider is still referenced by model group(s) (${refs.join(", ")}). Remove its route from those model groups first, then try again.`
      : "This provider is still referenced by a model group. Remove its route from the referencing model group first, then try again.";
  },
  SECRETARY_IDENTITY_IN_USE: (err) => {
    const refs = readSecretaryIdentityRefs(err);
    if (refs.length > 0) {
      const list = refs
        .map((s) => `"${s.name}" (${formatSecretaryMatchLabel(s.match, true)})`)
        .join(", ");
      const noun = refs.length === 1 ? "secretary" : "secretaries";
      return `Cannot uninstall this identity: still used by ${noun} ${list}. Rebind ${refs.length === 1 ? "this secretary" : "those secretaries"} in My Secretaries first, then retry uninstall.`;
    }
    return "Cannot uninstall this identity because one or more secretaries still reference it. Rebind those secretaries in My Secretaries first, then retry.";
  },
  GROUP_IDENTITY_IN_USE: (err) => {
    const seats = readGroupIdentitySeats(err);
    if (seats.length > 0) {
      const list = seats
        .map((s) => `"${s.groupName}" · ${s.memberName} (${formatSecretaryMatchLabel(s.match, true)})`)
        .join(", ");
      const noun = seats.length === 1 ? "group seat" : "group seats";
      return `Cannot uninstall this identity: still used by ${noun} ${list}. Rebind ${seats.length === 1 ? "this seat" : "those seats"} in Project Groups first, then retry uninstall.`;
    }
    return "Cannot uninstall this identity because one or more project group seats still reference it. Rebind those seats in Project Groups first, then retry.";
  },
  TOOL_IN_USE: (err) => {
    const { kind, users, combinations } = readToolInUseDetails(err);
    const kindName = kind === "skill" ? "Skill" : kind === "mcp" ? "MCP" : "tool";
    const parts: string[] = [];
    if (combinations.length > 0) {
      parts.push(`combination(s) ${combinations.map((c) => `"${c.name}"`).join(", ")}`);
    }
    if (users.length > 0) {
      parts.push(
        `consumer(s) ${users.map((u) => `${localizeToolUserLabel(u.ref, u.label, true)} "${u.name}"`).join(", ")}`,
      );
    }
    return parts.length > 0
      ? `Cannot uninstall this ${kindName}: still referenced by ${parts.join(" and ")}. Remove those references first, then retry uninstall.`
      : `Cannot uninstall this ${kindName} because active consumers or tool combinations still reference it. Remove those references first, then retry.`;
  },
  TOOL_CONFLICT: (err) => {
    const { target, sources } = readToolConflictDetails(err);
    if (target && sources.length > 0) {
      const sourceLabels = sources.map((source) => formatToolTargetLabel(source, true)).join(", ");
      return `Cannot save: ${sourceLabels} share the same target ${formatToolTargetLabel(target, true)} with different contents. Uncheck one of them or change its target ID, then try again.`;
    }
    if (target) {
      return `Cannot save: multiple tools with different contents share target ${formatToolTargetLabel(target, true)}. Uncheck one of them or change its target ID, then try again.`;
    }
    return "Cannot save: selected tools share the same target ID with different contents. Uncheck one of the conflicting tools or change its target ID, then try again.";
  },
  SECRETARY_CHANNEL_CONFIRMATION_REQUIRED: (err) => {
    const info = readSecretaryChannelConfirmation(err);
    if (info) {
      const subject = info.secretaryName ? `Secretary "${info.secretaryName}"` : "This secretary";
      const parts: string[] = [];
      if (info.transfers.length > 0) {
        parts.push(
          info.takeoverName
            ? `${formatChannelBucketList(info.transfers, false)} will transfer to "${info.takeoverName}"`
            : `${formatChannelBucketList(info.transfers, false)} will transfer to another secretary`,
        );
      }
      if (info.unbinds.length > 0) {
        parts.push(`${formatChannelBucketList(info.unbinds, false)} will become unbound`);
      }
      if (info.chatOnly.length > 0) {
        parts.push(`${formatChannelBucketList(info.chatOnly, false)} will clear chat bindings only (account ownership unchanged)`);
      }
      return `${subject} affects external channel bindings (${parts.join("; ")}). Close this dialog to review and confirm in the page, or adjust channel bindings first.`;
    }
    return "This secretary still has linked external channel bindings. Review each affected account's destination before confirming uninstall.";
  },
  CHIEF_SECRETARY_HANDOFF_REQUIRED:
    "This secretary is currently the Chief Secretary and cannot be removed directly. Hand off the Chief Secretary role to another secretary in My Secretaries first, then try again.",
  GATEWAY_KEY_DESTINATION_CHANGED:
    "This gateway's endpoint, protocol, or secret reference changed, so the previous key is blocked. Re-enter the API key in Desktop Settings → Credentials & Approvals.",
  BINARY_CONFLICT: (err) => {
    const name = readDetailLabel(err, "name", "file", "path");
    return name
      ? `Could not update Skill because both the new release and your local folder contain "${name}" in incompatible formats. Rename or move the local file out of the Skill folder and retry.`
      : "Could not update Skill because a local file conflicts with the new release in an incompatible format. Move or rename the conflicting file and retry.";
  },
  PROTOCOL_INCOMPATIBLE:
    "An older Hikoo background service is still running and is incompatible with this version. Choose \"Quit Hikoo & Background Service\" from the system tray, then reopen Hikoo.",
  REMOTE_SECRET_REVEAL_DISABLED:
    "Plaintext secret reading is disabled for remote clients on this runtime node. Enable it locally on the runtime node if needed.",
  MOBILE_DEVICE_REVOKED:
    "This client was unbound by the target runtime node. Pair again to reconnect.",
  MOBILE_GATEWAY_DISABLED:
    "Remote access is disabled on this local machine, so reverse mutual pairing cannot be established. Enable it in Settings → Remote Access first.",
  REMOTE_MUTUAL_NOT_OFFERED:
    "This pairing code only grants one-way access and does not allow reverse pairing. Ask the peer to enable mutual pairing and generate a new code.",
  REMOTE_MUTUAL_SELF_PAIR:
    "Cannot pair a runtime node with itself. Paste a pairing code from another device.",
  DAEMON_DISCOVERY_INVALID:
    "Hikoo's local background service state file is corrupted (likely from an unexpected exit). Reopen Hikoo to recover automatically, or quit completely and try again.",
  DAEMON_START_FAILED:
    "Hikoo's background service could not start. Quit Hikoo completely and reopen it; if the issue persists, check the startup log in the log folder.",
  DAEMON_STOPPED: "Hikoo's background service is not running. Reopen Hikoo and try again.",
  TERMINAL_CWD_NOT_FOUND: "Could not open terminal because the working directory no longer exists. Choose a valid folder and try again.",
  TERMINAL_START_FAILED: "Could not start the terminal shell. Try again or check your default terminal settings.",
  TERMINAL_PLATFORM_UNSUPPORTED: "Built-in terminal is unavailable in this Windows environment. Open in an external terminal (Windows Terminal / PowerShell) instead.",
  WORKSPACE_SANDBOX_UNAVAILABLE: (err) => {
    const reason = readDetailLabel(err, "reason");
    return reason
      ? `OS-level folder write locking is unavailable in this environment (${reason}). Uncheck "Restrict writes to workspace folder" and try again.`
      : "OS-level folder write locking is unavailable in this environment. Hikoo still configures a local proxy and isolated temp directory (without blocking direct connections that bypass the proxy) and cleans up child processes when supported. Uncheck directory write restriction and try again.";
  },
  SHELL_BRIDGE_UNAVAILABLE: "This page cannot connect to Hikoo's background service right now. Reopen the page or restart Hikoo.",
  COW_COPY_SPECIAL_FILE: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const kind = readCowSpecialFileKind(fsCode, false);
    const target = readCowPathLabel(err);
    const where = target ? ` ("${target}")` : "";
    return `Failed to copy workspace: the source folder contains a ${kind}${where} that cannot be cloned via standard copy. Remove it, switch workspace storage to the same volume for Copy-on-Write, or use in-place mode.`;
  },
  COW_COPY_PERMISSION_DENIED: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const target = readCowPathLabel(err);
    const where = target ? ` (${target})` : "";
    if (fsCode === "EROFS") {
      return `Failed to copy workspace: the destination volume is read-only${where}. Choose a writable storage folder and try again.`;
    }
    return `Failed to copy workspace: permission denied while accessing ${target ? `"${target}"` : "the source or destination folder"}. Check folder permissions and try again.`;
  },
  COW_COPY_NO_SPACE: (err) => {
    const fsCode = readDetailLabel(err, "fsCode");
    const target = readCowPathLabel(err);
    const where = target ? ` (${target})` : "";
    const reason = fsCode === "EDQUOT" ? "disk quota exceeded" : "not enough free disk space";
    return `Failed to copy workspace: ${reason}${where}. Cross-volume copy requires full duplicate space — free up space or switch storage to the source volume for Copy-on-Write.`;
  },
  COW_COPY_FAILED: (err) => {
    const target = readCowPathLabel(err);
    const fsCode = readDetailLabel(err, "fsCode");
    const detail = [target, fsCode].filter(Boolean).join(" · ");
    return detail
      ? `Failed to copy workspace files (${detail}). Verify that the source and destination folders are intact and accessible, then try again.`
      : "Failed to copy workspace files. Verify that the source and destination folders are intact and accessible, then try again.";
  },
  OPEN_PATH_UNAVAILABLE:
    "Opening files with the system default app is unavailable in this environment. Reveal the file in your file manager instead.",
  REVEAL_UNAVAILABLE:
    "Revealing files in your file manager is unavailable in this environment.",
  UNSAFE_OPEN_BLOCKED:
    "For safety, executables, scripts, and extensionless files cannot be opened directly with the system default app. Reveal the file in your file manager instead.",
  LOCAL_FILE_PROTECTED:
    "Files in protected directories, sensitive files, and symbolic links cannot be played, opened, or revealed in your file manager.",
};

const ZH_SYS_CODE_MESSAGES: Readonly<Record<string, string>> = {
  ECONNREFUSED: "连接失败，本机对应的服务没有响应。请先确认相关应用已打开，再重试。",
  ENOTFOUND: "无法连接目标服务，找不到对应的网络地址。请检查网络连接、代理或接口地址后重试。",
  ETIMEDOUT: "连接超时，目标服务长时间没有响应。请检查网络或服务状态后重试。",
  EACCES: "操作被系统拒绝，Hikoo 没有所需文件或目录的访问权限。请检查权限后重试。",
  EPERM: "操作被系统拒绝，Hikoo 没有所需文件或目录的访问权限。请检查权限后重试。",
  ENOENT: "找不到所需的文件或目录。请确认路径仍然存在后再重试。",
  ENOSPC: "当前磁盘空间不足，操作未能完成。清理出一些空间后再重试。",
};

const EN_SYS_CODE_MESSAGES: Readonly<Record<string, string>> = {
  ECONNREFUSED: "Connection failed — the local service did not respond. Make sure the app or service is running, then try again.",
  ENOTFOUND: "Could not reach the service — host address not found. Check your network, proxy, or endpoint settings and try again.",
  ETIMEDOUT: "Connection timed out — the service did not respond in time. Check your network or service status and try again.",
  EACCES: "Permission denied — Hikoo does not have access to the required file or directory. Check permissions and try again.",
  EPERM: "Permission denied — Hikoo does not have access to the required file or directory. Check permissions and try again.",
  ENOENT: "The required file or directory could not be found. Verify the path still exists and try again.",
  ENOSPC: "Not enough disk space to complete this operation. Free up some space and try again.",
};

function readSystemCode(error: unknown, err: VortexErrorLike): string | undefined {
  if (typeof err.details?.sysCode === "string" && Object.hasOwn(ZH_SYS_CODE_MESSAGES, err.details.sysCode)) {
    return err.details.sysCode;
  }
  let cur: unknown = error;
  for (let depth = 0; depth <= 2 && cur && typeof cur === "object"; depth += 1) {
    const rec = cur as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && Object.hasOwn(ZH_SYS_CODE_MESSAGES, rec.code)) {
      return rec.code;
    }
    cur = rec.cause;
  }
  return undefined;
}

/** Extracts the canonical detail/error/system code from any Vortex or wrapped error. */
export function extractVortexErrorCode(error: unknown): string | undefined {
  const err = asErrorLike(error);
  if (!err) return undefined;
  if (typeof err.details?.code === "string" && err.details.code) return err.details.code;
  if (typeof err.code === "string" && err.code) return err.code;
  return readSystemCode(error, err);
}

function isWhitelistedUserMessage(err: VortexErrorLike, rawMsg: string): boolean {
  if (err.details?.userFacing !== true && err.details?.localized !== true) return false;
  return HAS_HAN_RE.test(rawMsg);
}

function hasTechnicalNoise(msg: string): boolean {
  return TECH_NOISE_RE.test(msg) || LOCAL_PATH_RE.test(msg);
}

function isReadableEnBusinessMessage(msg: string): boolean {
  return Boolean(msg) && !GENERIC_EN_NOISE_RE.test(msg) && !hasTechnicalNoise(msg);
}

function isNativeJsRuntimeError(error: unknown, err: VortexErrorLike | null): boolean {
  if (
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    error instanceof ReferenceError ||
    error instanceof RangeError
  ) {
    return true;
  }
  return Boolean(err?.name && NATIVE_JS_ERROR_NAMES.has(err.name));
}

function workspaceMismatchText(zh: boolean): string {
  return zh
    ? "所选工作区目录与登记记录不一致（缺少或损坏 .hikoo/workspace.json），请前往「工作区」重新登记或修复该工作区后再试。"
    : "The selected workspace directory does not match its registration (missing or invalid .hikoo/workspace.json). Re-register or repair it in Workspaces and try again.";
}

function workspaceGroupExistsText(zh: boolean): string {
  return zh
    ? "所选工作区已绑定其他项目组，请更换工作区或新建工作区。"
    : "The selected workspace already belongs to another project group. Choose another workspace or create a new one.";
}

function resourceIdErrorText(raw: string): string | undefined {
  return INVALID_RESOURCE_ID_RE.test(raw) ? i18n.translate("shared.resourceId.error.invalidFormat") : undefined;
}

function mapRawTechnicalFallback(raw: string, zh: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const resourceIdText = resourceIdErrorText(trimmed);
  if (resourceIdText) return resourceIdText;
  if (WORKSPACE_MISMATCH_RE.test(trimmed)) {
    return workspaceMismatchText(zh);
  }
  if (WORKSPACE_GROUP_EXISTS_RE.test(trimmed)) {
    return workspaceGroupExistsText(zh);
  }
  if (/skill link escapes its root|file is outside its resource root/i.test(trimmed)) {
    return zh
      ? "技能或资源目录包含指向外部路径的符号链接，已被安全策略拦截。"
      : "A skill or resource folder contains a symlink pointing outside its root and was blocked for safety.";
  }
  if (/unsupported or cyclic skill entry/i.test(trimmed)) {
    return zh
      ? "技能目录存在循环软链接或不支持的文件类型，无法读取。"
      : "A skill folder contains a cyclic symlink or unsupported entry and could not be read.";
  }
  if (/log in with the cli before sharing credentials/i.test(trimmed)) {
    const loginEntry = (zh ? ZH_DETAIL_MESSAGES : EN_DETAIL_MESSAGES).LOGIN_REQUIRED;
    return typeof loginEntry === "function"
      ? loginEntry({ message: trimmed, details: { shareLogin: true } })
      : loginEntry;
  }
  if (/invalid vault master key/i.test(trimmed)) {
    return (zh ? ZH_DETAIL_MESSAGES : EN_DETAIL_MESSAGES).VAULT_MASTER_KEY_INVALID as string;
  }
  if (/plugin archive digest mismatch|invalid release signature/i.test(trimmed)) {
    return (zh ? ZH_DETAIL_MESSAGES : EN_DETAIL_MESSAGES).PLUGIN_DIGEST_MISMATCH as string;
  }
  if (/__vortexShell/i.test(trimmed)) {
    return (zh ? ZH_DETAIL_MESSAGES : EN_DETAIL_MESSAGES).SHELL_BRIDGE_UNAVAILABLE as string;
  }
  const missingAdapter = trimmed.match(/^no registered adapter for\s+(.+?)\.?$/i);
  if (missingAdapter) {
    const adapterTarget = missingAdapter[1]!.trim();
    return zh
      ? `未安装或未启用对应引擎适配器（${adapterTarget}），请前往「插件与市场」安装或启用。`
      : `No adapter plugin is installed or enabled for ${adapterTarget}. Install or enable it in Plugins & Market.`;
  }
  if (/^fetch failed$/i.test(trimmed)) {
    return zh
      ? "网络请求失败，无法连接到服务。请检查网络或确认相关服务已启动后重试。"
      : "Network request failed. Check your connection or make sure the service is running, then try again.";
  }
  if (/unexpected end of json input|unexpected token .+ in json|is not valid json/i.test(trimmed)) {
    return zh
      ? "返回的数据格式异常，暂时无法解析。请重试一次；如反复失败，请重启 Hikoo。"
      : "Received malformed data that could not be parsed. Please try again or restart Hikoo.";
  }
  const sysTable = zh ? ZH_SYS_CODE_MESSAGES : EN_SYS_CODE_MESSAGES;
  const sysMatch = trimmed.match(/\b(ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EACCES|EPERM|ENOENT|ENOSPC)\b/);
  if (sysMatch && Object.hasOwn(sysTable, sysMatch[1])) {
    return sysTable[sysMatch[1]];
  }
  if (hasTechnicalNoise(trimmed) || GENERIC_EN_NOISE_RE.test(trimmed)) {
    return (zh ? ZH_MESSAGES : EN_MESSAGES).INTERNAL;
  }
  return undefined;
}

function sanitizeDiagnosticText(text: string): string {
  return text
    .split(/\r?\n/)[0]
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(NAMED_CREDENTIAL_RE, (_m, q: string, key: string, sep: string) =>
      q ? `${q}${key}${q}${sep}${q}***${q}` : `${key}${sep}***`,
    )
    .replace(/\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]")
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s"'`<>|]+/g, "[LOCAL_PATH]")
    .trim();
}

/**
 * Extracts a sanitized one-line diagnostic detail string (for secondary "Details / Copy error"
 * surfaces) without leaking tokens, API keys, stack traces, or private home paths.
 */
export function formatVortexErrorDetail(error: unknown): string {
  if (error == null) return "";
  const err = asErrorLike(error);
  if (!err) return sanitizeDiagnosticText(String(error));
  const parts: string[] = [];
  const ref = errorRef(err);
  if (ref) parts.push(ref);
  if (typeof err.code === "string" && err.code) parts.push(err.code);
  if (typeof err.details?.code === "string" && err.details.code && err.details.code !== err.code) {
    parts.push(err.details.code);
  }
  const sysCode = readSystemCode(error, err);
  if (sysCode && !parts.includes(sysCode)) parts.push(sysCode);
  const rawMsg =
    (typeof err.message === "string" && err.message.trim()) ||
    (error instanceof Error && error.message.trim()) ||
    "";
  const cleanMsg = rawMsg ? sanitizeDiagnosticText(rawMsg) : "";
  if (cleanMsg) parts.push(cleanMsg);
  return parts.join(" · ");
}

function asErrorLike(error: unknown): VortexErrorLike | null {
  if (!error || typeof error !== "object") return null;
  const record = error as VortexErrorLike & { cause?: unknown };
  if (typeof record.code === "string" || record.details !== undefined) return record;
  if (record.cause && typeof record.cause === "object") {
    const cause = record.cause as VortexErrorLike;
    if (typeof cause.code === "string" || cause.details !== undefined) return cause;
  }
  return record;
}

function localizeValidationIssue(raw: string, zh: boolean): string {
  const resourceIdText = resourceIdErrorText(raw);
  if (resourceIdText) return resourceIdText;
  if (!zh || !raw || HAS_HAN_RE.test(raw)) return raw;
  const normalized = raw.replace(/^invalid input:\s*/i, "").trim();
  if (/^required$/i.test(normalized)) return "必填项不能为空";
  if (/^invalid url$/i.test(normalized)) return "网址格式不正确";
  if (/^invalid email$/i.test(normalized)) return "邮箱格式不正确";
  if (/^invalid string$/i.test(normalized) || /^expected string\b/i.test(normalized)) return "请输入有效的文字内容";
  if (/^expected number\b/i.test(normalized) || /^invalid number$/i.test(normalized)) return "请输入有效数字";
  if (/^expected boolean\b/i.test(normalized)) return "请选择开启或关闭";
  if (/^invalid enum value\b/i.test(normalized) || /^invalid option\b/i.test(normalized)) return "所选项不在允许范围内";
  const singleLineMax = normalized.match(/single line.*(?:at most|<=?)\s*(\d+)\s*char/i);
  if (singleLineMax) return `单行内容不能超过 ${singleLineMax[1]} 个字符，且不可包含换行`;
  const maxChars = normalized.match(/(?:at most|<=|no more than|exceeds?|maximum(?: of)?)\s*(\d+)\s*characters?/i);
  if (maxChars) return `内容不能超过 ${maxChars[1]} 个字符`;
  const minChars = normalized.match(/(?:at least|>=|minimum(?: of)?)\s*(\d+)\s*characters?/i);
  if (minChars) return `内容至少需要 ${minChars[1]} 个字符`;
  const maxItems = normalized.match(/(?:at most|<=|no more than|maximum(?: of)?)\s*(\d+)\s*(?:items?|steps?|entries)/i);
  if (maxItems) return `最多不能超过 ${maxItems[1]} 项`;
  if (/single line|must not contain (?:newlines|line breaks)/i.test(normalized)) return "内容不能包含换行符";
  if (/^string must contain at least \d+/i.test(normalized) || /^too small\b/i.test(normalized)) return "内容长度不足";
  if (/^string must contain at most \d+/i.test(normalized) || /^too big\b/i.test(normalized)) return "内容超出长度限制";
  if (/^unrecognized key/i.test(normalized)) return "包含不支持的配置项";
  return "内容格式不符合要求";
}

export interface FormatVortexErrorOptions {
  /** Optional caller-supplied path → friendly label resolver for structured validation issues. */
  fieldLabels?: Readonly<Record<string, string>> | ((path: string) => string | undefined);
}

function formatIssuePath(
  rawPath: VortexErrorIssue["path"],
  fieldLabels?: FormatVortexErrorOptions["fieldLabels"],
): string {
  const joined = Array.isArray(rawPath)
    ? rawPath.map((seg) => String(seg).trim()).filter(Boolean).join(".")
    : typeof rawPath === "string" && rawPath.trim()
      ? rawPath.trim()
      : "";
  if (!joined) return "";
  if (typeof fieldLabels === "function") {
    const mapped = fieldLabels(joined);
    if (mapped) return mapped;
  } else if (fieldLabels && Object.hasOwn(fieldLabels, joined)) {
    return fieldLabels[joined]!;
  }
  return joined;
}

function formatIssues(
  issues: readonly VortexErrorIssue[] | undefined,
  zh: boolean,
  fieldLabels?: FormatVortexErrorOptions["fieldLabels"],
): string {
  if (!Array.isArray(issues) || issues.length === 0) return "";
  const parts = issues
    .map((issue) => {
      const path = formatIssuePath(issue?.path, fieldLabels);
      const raw = typeof issue?.message === "string" ? issue.message.trim() : "";
      const msg = localizeValidationIssue(raw, zh);
      if (path && msg) return `${path}: ${msg}`;
      return msg || path;
    })
    .filter(Boolean);
  return parts.join(zh ? "；" : "; ");
}

function resolveOverride(
  overrides: VortexErrorOverrides | undefined,
  key: string | undefined,
  err: VortexErrorLike,
): string | undefined {
  if (!overrides || !key || !Object.hasOwn(overrides, key)) return undefined;
  const entry = overrides[key];
  return typeof entry === "function" ? entry(err) : entry;
}

/**
 * User-facing text for an error. Built-in copy for a registered detail code ends with the error's
 * public reference, which users quote when reporting a problem. Caller overrides and raw text passed
 * through unchanged are returned as they are.
 */
export function formatVortexError(
  error: unknown,
  overrides?: VortexErrorOverrides,
  options?: FormatVortexErrorOptions,
): string {
  const err = asErrorLike(error);
  const detailCode = typeof err?.details?.code === "string" ? err.details.code : undefined;
  const text = formatVortexErrorText(error, overrides, options);
  const ref = detailErrorRef(err);
  if (!ref || (overrides && detailCode && Object.hasOwn(overrides, detailCode)) || text.includes(ref) ||
    text === (typeof err?.message === "string" ? err.message.trim() : undefined)) return text;
  return i18n.get().toLowerCase().startsWith("zh") ? `${text}（错误编号 ${ref}）` : `${text} (error ${ref})`;
}

function formatVortexErrorText(
  error: unknown,
  overrides?: VortexErrorOverrides,
  options?: FormatVortexErrorOptions,
): string {
  const zh = i18n.get().toLowerCase().startsWith("zh");
  const err = asErrorLike(error);
  if (!err) {
    if (error == null) return zh ? "未知错误" : "Unknown error";
    const text = String(error);
    return mapRawTechnicalFallback(text, zh) ?? text;
  }

  const detailCode = typeof err.details?.code === "string" ? err.details.code : undefined;
  const code = typeof err.code === "string" ? err.code : undefined;

  const customDetail = resolveOverride(overrides, detailCode, err);
  if (customDetail) return customDetail;

  const detailTable = zh ? ZH_DETAIL_MESSAGES : EN_DETAIL_MESSAGES;
  if (detailCode && Object.hasOwn(detailTable, detailCode)) {
    const entry = detailTable[detailCode];
    return typeof entry === "function" ? entry(err) : entry;
  }

  const customCode = resolveOverride(overrides, code, err);
  if (!customCode && code && Object.hasOwn(detailTable, code)) {
    const entry = detailTable[code];
    return typeof entry === "function" ? entry(err) : entry;
  }

  const sysCode = !customCode ? readSystemCode(error, err) : undefined;
  if (sysCode) {
    const sysOverride = resolveOverride(overrides, sysCode, err);
    if (sysOverride) return sysOverride;
    return (zh ? ZH_SYS_CODE_MESSAGES : EN_SYS_CODE_MESSAGES)[sysCode];
  }

  if (!customCode && !detailCode && code === "NOT_FOUND" && typeof err.details?.capability === "string" && err.details.capability.trim()) {
    return formatMissingCapabilityMessage(err.details.capability.trim(), zh);
  }

  const table = zh ? ZH_MESSAGES : EN_MESSAGES;
  const base = customCode ?? (code && Object.hasOwn(table, code) ? table[code as VortexErrorCode] : undefined);

  const issueText = formatIssues(err.details?.issues, zh, options?.fieldLabels);
  if (base) {
    if (issueText) return zh ? `${base}：${issueText}` : `${base}: ${issueText}`;
    const rawMsg = typeof err.message === "string" ? err.message.trim() : "";
    if (!customCode && rawMsg) {
      const resourceIdText = resourceIdErrorText(rawMsg);
      if (resourceIdText) return resourceIdText;
      if (WORKSPACE_MISMATCH_RE.test(rawMsg)) return workspaceMismatchText(zh);
      if (code === "ALREADY_EXISTS" && WORKSPACE_GROUP_EXISTS_RE.test(rawMsg)) return workspaceGroupExistsText(zh);
      const missingAdapter = rawMsg.match(/^no registered adapter for\s+(.+?)\.?$/i);
      if (missingAdapter) {
        const adapterTarget = missingAdapter[1]!.trim();
        return zh
          ? `未安装或未启用对应引擎适配器（${adapterTarget}），请前往「插件与市场」安装或启用。`
          : `No adapter plugin is installed or enabled for ${adapterTarget}. Install or enable it in Plugins & Market.`;
      }
    }
    if (rawMsg && rawMsg !== base && !customCode) {
      if (zh) {
        if (isWhitelistedUserMessage(err, rawMsg) && !hasTechnicalNoise(rawMsg)) {
          return COMPLETE_ZH_SENTENCE_RE.test(rawMsg) ? rawMsg : `${base}（${rawMsg}）`;
        }
      } else if (isReadableEnBusinessMessage(rawMsg)) {
        return `${base} (${rawMsg})`;
      }
    }
    return base;
  }

  if (issueText) return issueText;
  const fallbackRaw =
    (error instanceof Error && error.message) ||
    (typeof err.message === "string" && err.message) ||
    String(error);
  const mappedFallback = mapRawTechnicalFallback(fallbackRaw, zh);
  if (mappedFallback) return mappedFallback;
  if (isNativeJsRuntimeError(error, err)) return (zh ? ZH_MESSAGES : EN_MESSAGES).INTERNAL;
  if (zh && (err.details?.userFacing === true || err.details?.localized === true) && !HAS_HAN_RE.test(fallbackRaw)) {
    return ZH_MESSAGES.INTERNAL;
  }
  return fallbackRaw;
}
