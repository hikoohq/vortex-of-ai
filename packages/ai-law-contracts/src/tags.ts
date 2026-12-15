export const OFFICIAL_MARKET_CATEGORIES = [
  "秘书", "忆庭", "协作管理", "知识沉淀", "研发", "架构", "工程", "设计", "产品", "审校", "运维", "测试",
  "模型网关", "外部渠道", "Harness 适配器", "通用",
] as const;

export const USER_TAG_KINDS = [
  "identity", "skill", "mcp", "combination", "harness", "gateway", "proxy-node", "template", "session", "secretary", "workspace",
] as const;
export type UserTagKind = typeof USER_TAG_KINDS[number];

export interface UserTagsStoreFile {
  specVersion: "1";
  migratedLegacy?: boolean;
  items: Record<string, string[]>;
  categories?: Record<string, string[]>;
}
