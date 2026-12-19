import type { MessageBundle } from "./i18n.js";

export const QUOTA_COMPONENTS_MESSAGES: MessageBundle = {
  "shared.quota.source.pool": { "zh-CN": "顺序池", en: "Pool" },
  "shared.quota.state.rateLimited": { "zh-CN": "触发限流", en: "Rate limited" },
  "shared.quota.state.retired": { "zh-CN": "接口已下线", en: "API retired" },
  "shared.quota.state.unsupported": { "zh-CN": "暂不支持", en: "Unsupported" },
  "shared.quota.state.notQueried": { "zh-CN": "未查询", en: "Not queried" },
  "shared.quota.state.disabled": { "zh-CN": "已停用", en: "Disabled" },
  "shared.quota.state.paidCreditsShort": { "zh-CN": "付费积分", en: "Paid credits" },

  "shared.quota.unsupported.notQueried.title": {
    "zh-CN": "尚未拉取实时额度",
    en: "No live quota fetched yet",
  },
  "shared.quota.unsupported.notQueried.guidance": {
    "zh-CN": "点击「刷新额度」或发起一次对话后，将自动记录最新订阅窗口或余额快照。",
    en: "Click Refresh Quota or start a turn to capture the latest window or balance snapshot.",
  },
  "shared.quota.unsupported.rateLimitHeaders.title": {
    "zh-CN": "仅通过请求响应头感知限流",
    en: "Rate-limit headers only",
  },
  "shared.quota.unsupported.rateLimitHeaders.guidance": {
    "zh-CN": "该供应商不提供余额查询接口，系统会在调用时从响应头实时捕获限流窗口与重试时间。",
    en: "This provider does not expose a balance API. Rate windows and retry timers are captured from live response headers.",
  },
  "shared.quota.unsupported.manualOnly.title": {
    "zh-CN": "需在供应商控制台查看",
    en: "Check provider console",
  },
  "shared.quota.unsupported.manualOnly.guidance": {
    "zh-CN": "该渠道暂未开放自动余额接口，请前往官方控制台核对额度与账单。",
    en: "Automated quota lookup is unavailable for this provider. View balance and billing in the official console.",
  },
  "shared.quota.unsupported.retired.title": {
    "zh-CN": "余额查询接口已下线",
    en: "Balance API retired",
  },
  "shared.quota.unsupported.retired.guidance": {
    "zh-CN": "上游供应商已停用该余额查询接口，请前往官方控制台查看最新用量。",
    en: "The upstream balance endpoint has been retired. Open the official console to inspect usage.",
  },
  "shared.quota.unsupported.runtimeOnly.title": {
    "zh-CN": "仅在运行期感知额度与限流",
    en: "Runtime-observed only",
  },
  "shared.quota.unsupported.runtimeOnly.guidance": {
    "zh-CN": "当前引擎仅在运行会话时回传限流状态；发生 429 或窗口更新后将自动展示。",
    en: "This engine reports quota and rate limits during active runs. Status appears automatically when observed.",
  },
  "shared.quota.unsupported.externalReadonly.title": {
    "zh-CN": "外部只读配置",
    en: "External read-only",
  },
  "shared.quota.unsupported.externalReadonly.guidance": {
    "zh-CN": "当前凭据由外部托管且为只读来源，无法主动拉取远端额度。",
    en: "Credentials are managed externally in read-only mode and cannot be actively queried.",
  },
  "shared.quota.unsupported.unsavedDraft.title": {
    "zh-CN": "保存配置后可查看额度",
    en: "Save configuration to query quota",
  },
  "shared.quota.unsupported.unsavedDraft.guidance": {
    "zh-CN": "当前表单尚未保存，请先保存后再点击刷新拉取实时额度。",
    en: "Save these draft settings first, then refresh to load live quota.",
  },
  "shared.quota.unsupported.unsupportedEngine.title": {
    "zh-CN": "当前引擎暂不支持额度查询",
    en: "Engine does not support quota queries",
  },
  "shared.quota.unsupported.unsupportedEngine.guidance": {
    "zh-CN": "该引擎适配器未提供额度读取能力；若遇到上游限流，仍会自动记录恢复提示。",
    en: "This engine adapter does not expose a quota API. Runtime rate limits will still be recorded when hit.",
  },
  "shared.quota.unsupported.generic.title": {
    "zh-CN": "暂不支持自动额度查询",
    en: "Automatic quota lookup unsupported",
  },
  "shared.quota.unsupported.generic.guidance": {
    "zh-CN": "上游未提供可查询的额度接口，可前往官方控制台查看或等待运行期限流回报。",
    en: "No upstream quota endpoint is available. Check the official console or rely on runtime limit signals.",
  },

  "shared.quota.inline.poolTitle": { "zh-CN": "顺序池状态", en: "Sequential Pool" },
  "shared.quota.inline.singleTitle": { "zh-CN": "额度详情", en: "Quota Details" },
  "shared.quota.inline.active": { "zh-CN": "当前", en: "Active" },
  "shared.quota.inline.primary": { "zh-CN": "优先", en: "Primary" },
  "shared.quota.inline.poolSummary": { "zh-CN": "#{rank} 生效", en: "#{rank} active" },
  "shared.quota.inline.poolCount": { "zh-CN": "{enabled}/{total} 启用", en: "{enabled}/{total} on" },
  "shared.quota.inline.poolExhausted": { "zh-CN": "顺序池已耗尽", en: "Pool exhausted" },
  "shared.quota.inline.poolNoneEnabled": { "zh-CN": "未启用成员", en: "None enabled" },
  "shared.quota.inline.poolNoActive": { "zh-CN": "暂无可用成员", en: "No available member" },
  "shared.quota.inline.poolPaid": { "zh-CN": "#{rank} 付费积分", en: "#{rank} paid credits" },
  "shared.quota.inline.moreItems": { "zh-CN": "+{count}", en: "+{count}" },

  "shared.quota.grid.usedPct": { "zh-CN": "已用 {pct}%", en: "{pct}% used" },
  "shared.quota.grid.balanceTitle": { "zh-CN": "可用余额", en: "Available Balance" },
  "shared.quota.grid.paidCreditsNote": {
    "zh-CN": "当前免费订阅窗口已满，正在消耗付费积分；启用顺序池时会优先切换至仍有免费窗口的账号。",
    en: "Free subscription window is full — consuming paid credits. Sequential pool prefers other accounts with free quota first.",
  },
  "shared.quota.grid.rateLimitedNote": {
    "zh-CN": "上游临时限流（429），等待冷却结束后将自动恢复可用。",
    en: "Temporarily rate limited (HTTP 429). Availability restores automatically after cooldown.",
  },
  "shared.quota.grid.exhaustedNote": {
    "zh-CN": "当前额度已耗尽，请等待周期重置、充值余额或切换其他账号/路线。",
    en: "Quota exhausted. Wait for window reset, top up balance, or switch to another account or route.",
  },
  "shared.quota.grid.nextReset": { "zh-CN": "预计重置：{time}", en: "Next reset: {time}" },

  "shared.quota.matrix.accountsTitle": { "zh-CN": "账号顺序池", en: "Account Sequential Pool" },
  "shared.quota.matrix.routesTitle": { "zh-CN": "多路线顺序池", en: "Route Sequential Pool" },
  "shared.quota.matrix.countAccounts": { "zh-CN": "{count} 个账号", en: "{count} accounts" },
  "shared.quota.matrix.countRoutes": { "zh-CN": "{count} 条路线", en: "{count} routes" },
  "shared.quota.matrix.emptyAccounts": { "zh-CN": "尚未添加官方账号", en: "No official accounts added yet" },
  "shared.quota.matrix.emptyRoutes": { "zh-CN": "尚未配置可用路线", en: "No routes configured yet" },
  "shared.quota.matrix.colPriority": { "zh-CN": "顺序", en: "Order" },
  "shared.quota.matrix.colTarget": { "zh-CN": "成员", en: "Member" },
  "shared.quota.matrix.colQuota": { "zh-CN": "实时额度", en: "Live Quota" },
  "shared.quota.matrix.colEnabled": { "zh-CN": "参与池", en: "Enabled" },
  "shared.quota.matrix.colActions": { "zh-CN": "操作", en: "Actions" },
  "shared.quota.matrix.dragHandle": {
    "zh-CN": "拖动调整「{name}」优先级（也可用键盘上下方向键）",
    en: "Drag to reorder “{name}” (or use Up/Down arrow keys)",
  },
  "shared.quota.matrix.moveUp": { "zh-CN": "上移优先级", en: "Move up" },
  "shared.quota.matrix.moveDown": { "zh-CN": "下移优先级", en: "Move down" },
  "shared.quota.matrix.setPrimary": { "zh-CN": "设为优先", en: "Set #1" },
  "shared.quota.matrix.primaryBadge": { "zh-CN": "优先", en: "Primary" },
  "shared.quota.matrix.activeBadge": { "zh-CN": "当前生效", en: "Active" },
  "shared.quota.matrix.toggleEnable": { "zh-CN": "启用或停用「{name}」", en: "Toggle “{name}”" },
  "shared.quota.matrix.remove": { "zh-CN": "移除", en: "Remove" },
  "shared.quota.matrix.expand": { "zh-CN": "展开详情", en: "Expand details" },
  "shared.quota.matrix.collapse": { "zh-CN": "收起详情", en: "Collapse details" },
  "shared.quota.matrix.earliestReset": { "zh-CN": "最早窗口重置：{time}", en: "Earliest window reset: {time}" },
  "shared.quota.matrix.refreshRow": { "zh-CN": "刷新「{name}」额度", en: "Refresh quota for “{name}”" },

  "shared.identity.override.accountPool": { "zh-CN": "账号 · 顺序池", en: "Account · Pool" },
  "shared.identity.specs.providerAccountPool": { "zh-CN": "官方账号顺序池", en: "Account Pool" },
  "shared.identity.specs.providerAccountPoolActive": { "zh-CN": "顺序池 · #{rank} {name}", en: "Pool · #{rank} {name}" },
  "shared.identity.specs.providerAccountPoolExhausted": { "zh-CN": "顺序池 · 已耗尽", en: "Pool · Exhausted" },
  "shared.identity.specs.providerAccountPoolUnavailable": { "zh-CN": "顺序池 · 暂无可用", en: "Pool · Unavailable" },
  "shared.identity.accountModeLabel": { "zh-CN": "官方账号调度方式", en: "Official Account Mode" },
  "shared.identity.accountModePool": { "zh-CN": "跟随引擎账号顺序池", en: "Follow Sequential Pool" },
  "shared.identity.accountModeFixed": { "zh-CN": "指定固定官方账号", en: "Pin Fixed Account" },
  "shared.identity.accountPoolDesc": {
    "zh-CN": "新会话与空闲后的下一轮将自动按顺序池选取首个有免费订阅额度的账号；活跃运行中的对话绝不中断。",
    en: "New sessions and idle next turns automatically pick the first enabled account with free quota; active turns are never interrupted.",
  },
  "shared.identity.accountPoolEmptyWarnTitle": {
    "zh-CN": "该引擎账号顺序池暂无可用账号",
    en: "No available accounts in engine pool",
  },
  "shared.identity.accountPoolEmptyWarnText": {
    "zh-CN": "请前往基类「账号池与额度」添加并登录至少 1 个官方账号，保存后即可按序自动调度。",
    en: "Add and sign in at least one official account in the base harness Accounts & Quota tab.",
  },
  "shared.identity.accountPoolExhaustedHint": {
    "zh-CN": "当前顺序池所有已启用账号均已耗尽或冷却中，待相关窗口重置后将自动恢复调度。",
    en: "All enabled accounts are exhausted or cooling down; scheduling resumes once blocking windows reset.",
  },
  "shared.identity.accountPoolRateLimitedHint": {
    "zh-CN": "当前顺序池所有已启用账号均处于限流冷却中，冷却结束后将自动恢复调度。",
    en: "All enabled accounts are temporarily rate limited; scheduling resumes after cooldown.",
  },
  "shared.identity.accountPoolAuthRequiredTitle": {
    "zh-CN": "账号顺序池需先登录",
    en: "Sign in required for account pool",
  },
  "shared.identity.accountPoolAuthRequiredHint": {
    "zh-CN": "当前已启用的账号均未登录或凭据异常，请先前往基类「账号池与额度」完成登录。",
    en: "All enabled accounts are signed out or have auth errors. Sign in under the base harness Accounts & Quota tab.",
  },
  "shared.identity.accountPoolAllDisabledHint": {
    "zh-CN": "当前顺序池中所有账号均已停用，请启用至少一个账号以恢复调度。",
    en: "All accounts in this pool are disabled. Enable at least one account to resume scheduling.",
  },
  "shared.identity.accountPoolUnavailableBadge": {
    "zh-CN": "顺序池暂无可用账号",
    en: "No usable account",
  },
  "shared.identity.accountPoolPaidHint": {
    "zh-CN": "免费订阅窗口均已满，当前正使用 #{rank} {name} 的付费积分兜底。",
    en: "Free windows are full — falling back to paid credits on #{rank} {name}.",
  },
  "shared.identity.accountPoolWinner": { "zh-CN": "当前池生效：#{rank} {name}", en: "Active in pool: #{rank} {name}" },
  "shared.identity.accountPoolQuotaTitle": { "zh-CN": "顺序池当前 · #{rank} {name}", en: "Pool Active · #{rank} {name}" },
  "shared.identity.accountPoolExhaustedItemTitle": { "zh-CN": "顺序池已耗尽 · #{rank} {name}", en: "Pool Exhausted · #{rank} {name}" },
  "shared.identity.accountPoolRateLimitedItemTitle": { "zh-CN": "顺序池冷却中 · #{rank} {name}", en: "Pool Cooling Down · #{rank} {name}" },
  "shared.identity.accountPoolQuotaEmptyTitle": { "zh-CN": "账号顺序池额度", en: "Account Pool Quota" },
  "shared.identity.refreshPoolBtn": { "zh-CN": "刷新池额度", en: "Refresh Pool" },
  "shared.identity.err.poolExhausted": {
    "zh-CN": "当前引擎账号顺序池中所有已启用账号额度均已耗尽，请等待窗口重置或新增账号。",
    en: "All enabled accounts in this engine's sequential pool are exhausted. Wait for reset or add another account.",
  },
  "shared.identity.issue.poolExhaustedTitle": { "zh-CN": "账号顺序池已耗尽", en: "Account pool exhausted" },
  "shared.identity.issue.poolExhaustedText": {
    "zh-CN": "该引擎账号顺序池暂无剩余额度，请检查账号池或等待周期重置。",
    en: "No remaining quota in this engine's account pool. Check the pool or wait for window reset.",
  },
  "shared.identity.issue.poolEmptyTitle": { "zh-CN": "账号顺序池为空", en: "Account pool is empty" },
  "shared.identity.issue.poolEmptyText": {
    "zh-CN": "当前身份已设为跟随账号顺序池，但该引擎尚未登录任何可用官方账号。",
    en: "This identity follows the sequential pool, but no signed-in official accounts are available.",
  },
  "shared.harnessAccounts.poolStrategy": { "zh-CN": "顺序池 · 优先免费窗口", en: "Sequential · Free first" },
  "shared.harnessAccounts.poolCardSub": {
    "zh-CN": "按 #1 → #2 → #3 顺序调度：新会话与空闲下一轮优先选取首个有免费订阅额度的启用账号，免费窗口全满时才降级付费积分。",
    en: "Ordered #1 → #2 → #3: new sessions and idle next turns prefer free subscription windows before paid credits fallback.",
  },
  "shared.harnessAccounts.poolExhaustedTitle": { "zh-CN": "账号顺序池已全部耗尽", en: "Account pool exhausted" },
  "shared.harnessAccounts.poolExhaustedText": {
    "zh-CN": "所有已启用账号均已耗尽或处于限流冷却，新会话与下一轮将暂不可用。",
    en: "All enabled accounts are exhausted or cooling down; new turns remain paused until blocking windows reset.",
  },
  "shared.harnessAccounts.poolRateLimitedTitle": { "zh-CN": "账号顺序池处于限流冷却", en: "Account pool rate limited" },
  "shared.harnessAccounts.poolRateLimitedText": {
    "zh-CN": "所有已启用账号均处于上游限流冷却中，冷却结束后将自动恢复调度。",
    en: "All enabled accounts are cooling down from rate limits; scheduling resumes once cooldown ends.",
  },
  "shared.harnessAccounts.poolAuthRequiredTitle": { "zh-CN": "账号顺序池需先登录", en: "Sign in required" },
  "shared.harnessAccounts.poolAuthRequiredText": {
    "zh-CN": "所有已启用账号均未登录或凭据异常，请先完成登录后再参与顺序池调度。",
    en: "All enabled accounts are signed out or have auth errors. Sign in to enable pool scheduling.",
  },
  "shared.harnessAccounts.poolPaidTitle": { "zh-CN": "当前使用付费积分兜底", en: "Paid credits fallback active" },
  "shared.harnessAccounts.poolPaidText": {
    "zh-CN": "免费订阅窗口已全满，正临时使用付费积分账号；任意免费窗口重置后将自动优先切回。",
    en: "Free subscription windows are full. Temporarily using paid credits until any free window resets.",
  },
  "shared.harnessAccounts.poolNoneEnabledText": {
    "zh-CN": "所有官方账号均已停用，跟随顺序池的身份将无法自动调度。",
    en: "All official accounts are disabled; pool-mode identities cannot schedule turns.",
  },
  "shared.harnessAccounts.activeFreeBadge": { "zh-CN": "当前生效", en: "Active" },
  "shared.harnessAccounts.activePaidBadge": { "zh-CN": "当前·付费兜底", en: "Active · Paid" },
  "shared.harnessAccounts.reorderedOk": { "zh-CN": "已更新账号顺序池优先级。", en: "Updated account pool priority order." },
  "shared.harnessAccounts.setPrimaryOk": { "zh-CN": "已将「{label}」设为 #1 优先账号并启用。", en: "Set “{label}” as #1 primary and enabled." },
  "shared.harnessAccounts.toggledOnOk": { "zh-CN": "已启用账号「{label}」参与顺序池调度。", en: "Enabled “{label}” in sequential pool." },
  "shared.harnessAccounts.toggledOffOk": { "zh-CN": "已停用账号「{label}」（不参与顺序池调度）。", en: "Disabled “{label}” from sequential pool." },
  "shared.harnessAccounts.poolRefreshedOk": { "zh-CN": "已刷新 {count} 个账号的实时额度。", en: "Refreshed live quota for {count} accounts." },
  "shared.harnessAccounts.poolRefreshedAllFailed": {
    "zh-CN": "实时额度刷新失败：{failed} 个账号均未能获取额度。",
    en: "Live quota refresh failed for all {failed} accounts.",
  },
  "shared.harnessAccounts.poolRefreshedNoData": {
    "zh-CN": "已完成刷新，但 {empty} 个账号暂无可展示额度数据。",
    en: "Refresh finished, but {empty} accounts returned no quota data.",
  },
  "shared.harnessAccounts.poolRefreshedPartial": {
    "zh-CN": "额度刷新部分完成：{parts}。",
    en: "Quota refresh partially completed: {parts}.",
  },
  "shared.harnessAccounts.poolRefreshPartOk": { "zh-CN": "{count} 个成功", en: "{count} succeeded" },
  "shared.harnessAccounts.poolRefreshPartFailed": { "zh-CN": "{count} 个失败", en: "{count} failed" },
  "shared.harnessAccounts.poolRefreshPartEmpty": { "zh-CN": "{count} 个无数据", en: "{count} no data" },
  "shared.harnessAccounts.poolRefreshedNoQuota": {
    "zh-CN": "暂未获取到额度记录，请发起一次对话或稍后再试。",
    en: "No quota data available yet. Start a conversation or try again later.",
  },
  "shared.harnessAccounts.poolRefreshedKeptCache": {
    "zh-CN": "未取得最新额度，已保留 {count} 个账号的上次缓存。",
    en: "Latest quota could not be fetched; kept the last cached data for {count} accounts.",
  },
  "shared.harnessAccounts.poolRefreshedNoDataMixed": {
    "zh-CN": "{cached} 个账号未取得最新额度，已保留上次缓存；{fresh} 个账号暂未获取到额度记录。",
    en: "{cached} accounts kept their last cached data; {fresh} accounts have no quota data yet.",
  },
  "shared.harnessAccounts.poolRefreshPartKept": { "zh-CN": "{count} 个保留缓存", en: "{count} kept cache" },

  "shared.harnessAccounts.quotaRefreshFallback": {
    "zh-CN": "未取得最新额度，已保留上次缓存。",
    en: "Latest quota could not be fetched; showing the last cached data.",
  },
  "shared.harnessAccounts.quotaRefreshNoCache": {
    "zh-CN": "暂未获取到额度记录，请发起一次对话或稍后再试。",
    en: "No quota data available yet. Start a conversation or try again later.",
  },
  "shared.harness.quotaRefreshFallback": {
    "zh-CN": "未取得最新额度，已保留上次缓存。",
    en: "Latest quota could not be fetched; showing the last cached data.",
  },
  "shared.harness.quotaRefreshNoCache": {
    "zh-CN": "暂未获取到额度记录，请发起一次对话或稍后再试。",
    en: "No quota data available yet. Start a conversation or try again later.",
  },
  "shared.identity.quotaRefreshFallback": {
    "zh-CN": "未取得最新额度，已保留上次缓存。",
    en: "Latest quota could not be fetched; showing the last cached data.",
  },
  "shared.identity.quotaRefreshNoCache": {
    "zh-CN": "暂未获取到额度记录，请发起一次对话或稍后再试。",
    en: "No quota data available yet. Start a conversation or try again later.",
  },
};
