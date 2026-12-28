import type { MessageBundle } from "./i18n.js";

export const WORKSPACE_SERVICES_MESSAGES: MessageBundle = {
  "shared.services.section.managed": { "zh-CN": "托管服务", en: "Managed Services" },
  "shared.services.section.managedSub": {
    "zh-CN": "由工作区 .hikoo/workspace.json 声明，Hikoo 自动分配防撞端口并托管启停与日志。",
    en: "Declared in .hikoo/workspace.json. Hikoo allocates conflict-free ports and supervises lifecycle and logs.",
  },
  "shared.services.section.external": { "zh-CN": "外部登记端口", en: "External Registered Ports" },
  "shared.services.section.externalSub": {
    "zh-CN": "由项目脚本或成员 MCP 登记的外部端口租约，释放仅移除登记，绝不终止外部进程。",
    en: "External port leases registered via scripts or MCP. Releasing removes the lease only without stopping the process.",
  },
  "shared.services.section.portRange": { "zh-CN": "工作区端口段", en: "Workspace Port Range" },
  "shared.services.section.portRangeSub": {
    "zh-CN": "限定本工作区自动分配的端口区间（留空则使用默认池 4100–4999）。",
    en: "Restricts automatic port allocation for this workspace (leave blank for default pool 4100–4999).",
  },
  "shared.services.section.globalPorts": { "zh-CN": "跨工作区端口占用", en: "Global Port Allocations" },
  "shared.services.section.globalPortsSub": {
    "zh-CN": "全本机活跃工作区端口租约只读视图，便于排查跨项目组冲突。",
    en: "Read-only view of all active port leases across workspaces to inspect cross-group usage.",
  },

  "shared.services.summary.aria": { "zh-CN": "工作区服务状态概览", en: "Workspace services summary" },
  "shared.services.summary.running": {
    "zh-CN": "{count} 运行中",
    en: { one: "{count} running", other: "{count} running" },
  },
  "shared.services.summary.declared": {
    "zh-CN": "{count} 项服务",
    en: { one: "{count} service", other: "{count} services" },
  },
  "shared.services.summary.external": {
    "zh-CN": "{count} 外部端口",
    en: { one: "{count} external port", other: "{count} external ports" },
  },
  "shared.services.summary.errors": {
    "zh-CN": "{count} 异常",
    en: { one: "{count} error", other: "{count} errors" },
  },
  "shared.services.summary.restartRequired": {
    "zh-CN": "{count} 待重启",
    en: { one: "{count} restart pending", other: "{count} restarts pending" },
  },

  "shared.services.status.ready": { "zh-CN": "运行就绪", en: "Ready" },
  "shared.services.status.starting": { "zh-CN": "启动中", en: "Starting" },
  "shared.services.status.stopped": { "zh-CN": "已停止", en: "Stopped" },
  "shared.services.status.exited": { "zh-CN": "已退出", en: "Exited" },
  "shared.services.status.error": { "zh-CN": "异常", en: "Error" },

  "shared.services.action.add": { "zh-CN": "添加服务", en: "Add Service" },
  "shared.services.action.refresh": { "zh-CN": "刷新", en: "Refresh" },
  "shared.services.action.stopAll": { "zh-CN": "全部停止", en: "Stop All" },
  "shared.services.action.start": { "zh-CN": "启动", en: "Start" },
  "shared.services.action.stop": { "zh-CN": "停止", en: "Stop" },
  "shared.services.action.restart": { "zh-CN": "重启", en: "Restart" },
  "shared.services.action.logs": { "zh-CN": "日志", en: "Logs" },
  "shared.services.action.hideLogs": { "zh-CN": "收起日志", en: "Hide Logs" },
  "shared.services.action.edit": { "zh-CN": "编辑", en: "Edit" },
  "shared.services.action.delete": { "zh-CN": "删除", en: "Delete" },
  "shared.services.action.open": { "zh-CN": "打开", en: "Open" },
  "shared.services.action.copy": { "zh-CN": "复制", en: "Copy" },
  "shared.services.action.copied": { "zh-CN": "已复制", en: "Copied" },
  "shared.services.action.release": { "zh-CN": "释放租约", en: "Release Lease" },
  "shared.services.action.saveRange": { "zh-CN": "保存端口段", en: "Save Range" },
  "shared.services.action.clearRange": { "zh-CN": "恢复默认", en: "Use Default" },
  "shared.services.action.reset": { "zh-CN": "还原", en: "Reset" },
  "shared.services.action.expandGlobal": { "zh-CN": "展开查看", en: "Show" },
  "shared.services.action.collapseGlobal": { "zh-CN": "收起", en: "Hide" },
  "shared.services.action.retry": { "zh-CN": "重试加载", en: "Retry" },

  "shared.services.badge.autoStart": { "zh-CN": "自动启动", en: "Auto-start" },
  "shared.services.badge.restartRequired": { "zh-CN": "待重启生效", en: "Restart required" },
  "shared.services.notice.restartRequired": {
    "zh-CN": "当前仍在运行旧配置进程，上方已保存的新配置需重启服务后生效。",
    en: "The previous process is still running; restart this service to apply the saved configuration above.",
  },
  "shared.services.badge.managed": { "zh-CN": "托管", en: "Managed" },
  "shared.services.badge.external": { "zh-CN": "外部", en: "External" },
  "shared.services.badge.currentWs": { "zh-CN": "当前工作区", en: "Current" },
  "shared.services.badge.preferredFallback": {
    "zh-CN": "偏好 :{preferred} 已占用 → 已分配 :{port}",
    en: "Preferred :{preferred} busy → assigned :{port}",
  },
  "shared.services.badge.preferred": { "zh-CN": "偏好 :{port}", en: "Preferred :{port}" },
  "shared.services.badge.pid": { "zh-CN": "PID {pid}", en: "PID {pid}" },
  "shared.services.badge.exitCode": { "zh-CN": "退出码 {code}", en: "Exit {code}" },
  "shared.services.badge.signal": { "zh-CN": "信号 {signal}", en: "Signal {signal}" },

  "shared.services.meta.cwd": { "zh-CN": "目录 {cwd}", en: "Dir {cwd}" },
  "shared.services.meta.health": { "zh-CN": "探活 {path}", en: "Health {path}" },
  "shared.services.meta.envVar": { "zh-CN": "变量 {envVar}", en: "Env {envVar}" },
  "shared.services.meta.portDefault": { "zh-CN": "默认池 4100–4999", en: "Default 4100–4999" },
  "shared.services.meta.portRangeValue": { "zh-CN": "端口段 {start}–{end}", en: "Range {start}–{end}" },

  "shared.services.empty.title": { "zh-CN": "尚未声明托管服务", en: "No managed services declared" },
  "shared.services.empty.text": {
    "zh-CN": "添加开发服务器或预览服务声明，即可一键启停、自动分配不冲突端口并查看实时日志。",
    en: "Add a dev server or preview service to start/stop in one click with conflict-free ports and live logs.",
  },
  "shared.services.empty.readOnlyText": {
    "zh-CN": "当前工作区处于只读模式，暂无声明服务。",
    en: "This workspace is read-only and has no declared services.",
  },
  "shared.services.loadFailed.title": { "zh-CN": "未能加载服务列表", en: "Could not load services" },
  "shared.services.loadFailed.text": {
    "zh-CN": "请先重新加载当前工作区配置，再添加或修改服务声明，以免覆盖既有配置。",
    en: "Reload this workspace before adding or editing declarations to avoid overwriting existing config.",
  },
  "shared.services.external.empty": {
    "zh-CN": "当前无外部登记端口。自定义脚本或成员可通过 MCP 工具 manage_port 统一登记。",
    en: "No external ports registered. Custom scripts or members can register via the manage_port MCP tool.",
  },
  "shared.services.global.empty": {
    "zh-CN": "当前全本机没有活跃的跨工作区端口租约。",
    en: "No active port leases across any workspace right now.",
  },
  "shared.services.global.loading": { "zh-CN": "正在读取全局端口占用…", en: "Loading global port allocations…" },
  "shared.services.loading": { "zh-CN": "正在加载工作区服务与端口…", en: "Loading workspace services and ports…" },
  "shared.services.readOnlyNotice": {
    "zh-CN": "当前工作区目录不可写或已缺失，服务启停与配置编辑已禁用。",
    en: "This workspace is read-only or missing its directory. Service controls and editing are disabled.",
  },
  "shared.services.bridgeUnavailable": {
    "zh-CN": "当前环境暂未连接 Hikoo 后台服务。",
    en: "Hikoo background service bridge is unavailable.",
  },

  "shared.services.logs.title": { "zh-CN": "运行日志", en: "Service Logs" },
  "shared.services.logs.count": {
    "zh-CN": "{count} 行",
    en: { one: "{count} line", other: "{count} lines" },
  },
  "shared.services.logs.truncated": {
    "zh-CN": "仅保留最近 {count} 行（总计 {total} 行）",
    en: "Showing latest {count} of {total} lines",
  },
  "shared.services.logs.empty": { "zh-CN": "暂无日志输出。", en: "No log output yet." },
  "shared.services.logs.loading": { "zh-CN": "正在加载日志…", en: "Loading logs…" },
  "shared.services.unnamedWorkspace": { "zh-CN": "未命名工作区", en: "Unnamed workspace" },
  "shared.services.logs.copied": { "zh-CN": "已复制日志内容。", en: "Copied logs to clipboard." },
  "shared.services.logs.sysStarting": { "zh-CN": "服务正在启动。", en: "Service starting." },
  "shared.services.logs.sysReady": { "zh-CN": "服务已就绪。", en: "Service ready." },
  "shared.services.logs.sysStopped": { "zh-CN": "服务已停止。", en: "Service stopped." },
  "shared.services.logs.sysExited": { "zh-CN": "服务已退出。", en: "Service exited." },
  "shared.services.logs.sysError": { "zh-CN": "服务异常停止。", en: "Service stopped with error." },

  "shared.services.range.startLabel": { "zh-CN": "起始端口", en: "Start port" },
  "shared.services.range.endLabel": { "zh-CN": "结束端口", en: "End port" },
  "shared.services.range.startPlaceholder": { "zh-CN": "例如 4100", en: "e.g. 4100" },
  "shared.services.range.endPlaceholder": { "zh-CN": "例如 4999", en: "e.g. 4999" },
  "shared.services.range.saved": { "zh-CN": "已保存工作区端口段。", en: "Saved workspace port range." },
  "shared.services.range.cleared": { "zh-CN": "已恢复使用默认端口池（4100–4999）。", en: "Reset to default port pool (4100–4999)." },
  "shared.services.range.errBoth": {
    "zh-CN": "起始端口与结束端口需同时填写，或全部留空使用默认池。",
    en: "Fill in both start and end ports, or leave both empty to use the default pool.",
  },
  "shared.services.range.errBounds": {
    "zh-CN": "端口须为 1024–65535 之间的整数，且起始端口不得大于结束端口。",
    en: "Ports must be integers between 1024 and 65535, with start ≤ end.",
  },

  "shared.services.form.eyebrow": { "zh-CN": "工作区托管服务", en: "Managed Workspace Service" },
  "shared.services.form.createTitle": { "zh-CN": "添加服务声明", en: "Add Service" },
  "shared.services.form.editTitle": { "zh-CN": "编辑服务「{name}」", en: "Edit Service “{name}”" },
  "shared.services.form.nameLabel": { "zh-CN": "服务名称", en: "Service name" },
  "shared.services.form.namePlaceholder": { "zh-CN": "例如 前端预览、API 服务", en: "e.g. Web Preview, API Server" },
  "shared.services.form.idLabel": { "zh-CN": "服务 ID", en: "Service ID" },
  "shared.services.form.idPlaceholder": { "zh-CN": "例如 web-preview", en: "e.g. web-preview" },
  "shared.services.form.idHint": {
    "zh-CN": "1–64 位小写字母、数字或连字符，工作区内唯一。",
    en: "1–64 lowercase letters, digits, or hyphens; unique within this workspace.",
  },
  "shared.services.form.idLockedHint": {
    "zh-CN": "已有服务 ID 不可更改；修改配置后重启服务生效。",
    en: "Existing service ID cannot be changed; restart the service to apply updated config.",
  },
  "shared.services.form.commandLabel": { "zh-CN": "启动命令", en: "Start command" },
  "shared.services.form.commandPlaceholder": {
    "zh-CN": "例如 pnpm dev --port $PORT",
    en: "e.g. pnpm dev --port $PORT",
  },
  "shared.services.form.commandArgvHint": {
    "zh-CN": "原配置为参数数组形式，保留不变可原样保存，修改将按命令串保存。",
    en: "Defined as argv array in workspace.json. Leave unchanged to preserve argv, or edit to save as command string.",
  },
  "shared.services.form.cwdLabel": { "zh-CN": "相对目录（可选）", en: "Relative directory (optional)" },
  "shared.services.form.cwdPlaceholder": { "zh-CN": "留空为工作区根目录，如 apps/web", en: "Workspace root if blank, e.g. apps/web" },
  "shared.services.form.protocolLabel": { "zh-CN": "协议", en: "Protocol" },
  "shared.services.form.preferredLabel": { "zh-CN": "偏好端口（可选）", en: "Preferred port (optional)" },
  "shared.services.form.preferredPlaceholder": { "zh-CN": "如 4100，冲突自动顺延", en: "e.g. 4100 (auto-fallback)" },
  "shared.services.form.envVarLabel": { "zh-CN": "端口环境变量名", en: "Port env var" },
  "shared.services.form.envVarPlaceholder": { "zh-CN": "默认 PORT", en: "Default PORT" },
  "shared.services.form.healthPathLabel": { "zh-CN": "健康检查路径（可选）", en: "Health check path (optional)" },
  "shared.services.form.healthPathPlaceholder": { "zh-CN": "如 /health 或 /", en: "e.g. /health or /" },
  "shared.services.form.healthPathTcpHint": {
    "zh-CN": "TCP 协议通过端口建连自动探活，无需填写 HTTP 健康路径。",
    en: "TCP services probe readiness by socket connect; HTTP health path is not used.",
  },
  "shared.services.form.urlTemplateLabel": { "zh-CN": "URL 模板（可选）", en: "URL template (optional)" },
  "shared.services.form.urlTemplatePlaceholder": { "zh-CN": "默认 http://127.0.0.1:{port}", en: "Default http://127.0.0.1:{port}" },
  "shared.services.form.envLabel": { "zh-CN": "普通环境变量（可选，每行 KEY=VALUE）", en: "Environment variables (optional, KEY=VALUE per line)" },
  "shared.services.form.envPlaceholder": { "zh-CN": "NODE_ENV=development\nHOST=127.0.0.1", en: "NODE_ENV=development\nHOST=127.0.0.1" },
  "shared.services.form.envHint": {
    "zh-CN": "仅填非敏感普通变量；请勿写入密钥或保留系统变量。",
    en: "Non-sensitive variables only; do not store secrets or reserved system variables.",
  },
  "shared.services.form.envMultilineHint": {
    "zh-CN": "原配置包含多行环境变量值，保留不变将原样透传；编辑将按单行 KEY=VALUE 覆盖。",
    en: "Existing env contains multiline values. Leave unchanged to preserve verbatim; editing overwrites as single-line KEY=VALUE.",
  },
  "shared.services.form.autoStartLabel": { "zh-CN": "项目组激活时自动拉起此服务", en: "Auto-start when project group becomes active" },
  "shared.services.form.saveCreate": { "zh-CN": "添加并保存", en: "Add & Save" },
  "shared.services.form.saveEdit": { "zh-CN": "保存修改", en: "Save Changes" },

  "shared.services.form.errName": { "zh-CN": "请填写 1–80 字符的单行服务名称。", en: "Enter a single-line service name (1–80 chars)." },
  "shared.services.form.errId": {
    "zh-CN": "服务 ID 须为 1–64 位小写字母、数字或连字符，且以字母或数字开头。",
    en: "Service ID must be 1–64 lowercase letters, digits, or hyphens, starting with a letter or digit.",
  },
  "shared.services.form.errIdDup": { "zh-CN": "服务 ID「{id}」已存在，请更换其他 ID。", en: "Service ID “{id}” already exists." },
  "shared.services.form.errCommand": { "zh-CN": "请填写非空启动命令（不超过 2048 字符）。", en: "Enter a non-empty start command (max 2048 chars)." },
  "shared.services.form.errCwd": {
    "zh-CN": "工作目录必须为工作区内的相对路径，禁止绝对路径或 .. 越界。",
    en: "Directory must be a relative path inside the workspace (no absolute paths or ..).",
  },
  "shared.services.form.errPreferred": {
    "zh-CN": "偏好端口须为 1024–65535 之间的整数。",
    en: "Preferred port must be an integer between 1024 and 65535.",
  },
  "shared.services.form.errEnvVar": {
    "zh-CN": "环境变量名须以字母或下划线开头，且不可使用受保护系统键。",
    en: "Env var must start with a letter or underscore and cannot use reserved system keys.",
  },
  "shared.services.form.errHealthPath": {
    "zh-CN": "健康检查路径须以 / 开头且不含空白字符。",
    en: "Health path must start with / and contain no whitespace.",
  },
  "shared.services.form.errUrlTemplate": {
    "zh-CN": "URL 模板须以 http://、https:// 或 tcp:// 开头。",
    en: "URL template must start with http://, https://, or tcp://.",
  },
  "shared.services.form.errEnvLine": {
    "zh-CN": "环境变量第 {line} 行格式无效或使用了受保护键，请按 KEY=VALUE 填写。",
    en: "Invalid or reserved environment variable on line {line}; use KEY=VALUE.",
  },

  "shared.services.confirm.deleteTitle": { "zh-CN": "删除服务「{name}」？", en: "Delete service “{name}”?" },
  "shared.services.confirm.deleteText": {
    "zh-CN": "将从 .hikoo/workspace.json 移除该服务声明。",
    en: "Removes this service declaration from .hikoo/workspace.json.",
  },
  "shared.services.confirm.deleteRunningText": {
    "zh-CN": "该服务当前正在运行，删除将先安全停止其托管进程并释放端口，再移除声明。",
    en: "This service is currently running. Deleting will safely stop its managed process, release its port, and remove the declaration.",
  },
  "shared.services.confirm.stopAllTitle": { "zh-CN": "停止全部托管服务？", en: "Stop all managed services?" },
  "shared.services.confirm.stopAllText": {
    "zh-CN": "将安全停止本工作区全部运行中的托管服务并释放其托管端口；外部登记端口的进程不受影响。",
    en: "Safely stops all running managed services in this workspace and releases their ports. External processes are untouched.",
  },
  "shared.services.confirm.releaseTitle": { "zh-CN": "释放外部端口租约 :{port}？", en: "Release external port lease :{port}?" },
  "shared.services.confirm.releaseText": {
    "zh-CN": "仅从全局端口注册簿移除登记记录，绝不终止外部进程。",
    en: "Removes the record from the global port registry only. It never stops or signals external processes.",
  },

  "shared.services.toast.started": { "zh-CN": "已启动服务「{name}」（:{port}）。", en: "Started “{name}” on :{port}." },
  "shared.services.toast.starting": { "zh-CN": "正在启动服务「{name}」（:{port}）…", en: "Starting “{name}” on :{port}…" },
  "shared.services.toast.stopped": { "zh-CN": "已停止服务「{name}」。", en: "Stopped “{name}”." },
  "shared.services.toast.restarted": { "zh-CN": "正在重启服务「{name}」…", en: "Restarting “{name}”…" },
  "shared.services.toast.stoppedAll": { "zh-CN": "已停止本工作区全部托管服务。", en: "Stopped all managed services in this workspace." },
  "shared.services.toast.saved": { "zh-CN": "已保存服务配置。", en: "Saved service configuration." },
  "shared.services.toast.savedRestartRequired": {
    "zh-CN": "已保存「{name}」的新配置；旧进程仍在运行，重启后生效。",
    en: "Saved updated config for “{name}”; previous process is still running—restart to apply.",
  },
  "shared.services.toast.deleted": { "zh-CN": "已删除服务「{name}」。", en: "Deleted service “{name}”." },
  "shared.services.toast.released": { "zh-CN": "已释放外部端口租约 :{port}（未终止进程）。", en: "Released external port lease :{port} (process untouched)." },
  "shared.services.toast.urlCopied": { "zh-CN": "已复制地址：{url}", en: "Copied URL: {url}" },

  "shared.services.error.portConflict": {
    "zh-CN": "端口 :{port} 已被工作区「{workspace}」的 {service} 占用。",
    en: "Port :{port} is already in use by {service} in workspace “{workspace}”.",
  },
  "shared.services.error.portConflictSuggest": {
    "zh-CN": "端口 :{port} 已被工作区「{workspace}」的 {service} 占用，建议改用空闲端口 :{suggested}。",
    en: "Port :{port} is in use by {service} in workspace “{workspace}”. Suggested free port: :{suggested}.",
  },
  "shared.services.error.portRangeExhausted": {
    "zh-CN": "当前端口段已无可用空闲端口，请扩大端口段或停止闲置服务。",
    en: "No free ports remain in the configured range. Expand the range or stop idle services.",
  },
  "shared.services.error.serviceNotFound": {
    "zh-CN": "未找到该服务声明，请刷新列表。",
    en: "Service declaration not found. Refresh the list.",
  },
  "shared.services.error.managedPort": {
    "zh-CN": "该端口由运行中的托管服务占用，请先停止服务再释放端口。",
    en: "This port belongs to a running managed service. Stop the service first.",
  },
  "shared.services.error.startFailed": {
    "zh-CN": "服务启动失败：{detail}",
    en: "Service failed to start: {detail}",
  },
  "shared.services.error.startFailedGeneric": {
    "zh-CN": "服务未能正常就绪，请展开日志排查启动命令或端口配置。",
    en: "Service failed to become ready. Expand logs to inspect the command or port configuration.",
  },
  "shared.services.error.exitedCode": {
    "zh-CN": "服务异常退出（退出码 {code}）。",
    en: "Service exited with code {code}.",
  },
  "shared.services.error.exitedSignal": {
    "zh-CN": "服务被信号 {signal} 终止。",
    en: "Service terminated by signal {signal}.",
  },
  "shared.services.error.healthTimedOut": {
    "zh-CN": "服务健康检查超时，未能按期就绪。",
    en: "Service health check timed out.",
  },
  "shared.services.error.stoppedBeforeReady": {
    "zh-CN": "服务在就绪前已停止。",
    en: "Service stopped before it was ready.",
  },

  "shared.services.global.colWorkspace": { "zh-CN": "工作区", en: "Workspace" },
  "shared.services.global.colService": { "zh-CN": "服务", en: "Service" },
  "shared.services.global.colPort": { "zh-CN": "端口", en: "Port" },
  "shared.services.global.colKind": { "zh-CN": "类型", en: "Kind" },
  "shared.services.global.colUrl": { "zh-CN": "地址", en: "Address" },
};
