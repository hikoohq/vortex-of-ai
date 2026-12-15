export const issueCodes = {
  HARNESS_NOT_FOUND: "HARNESS_NOT_FOUND",
  TOOL_NOT_FOUND: "TOOL_NOT_FOUND",
  TOOL_VERSION_UNSUPPORTED: "TOOL_VERSION_UNSUPPORTED",
  TOOL_CONFLICT: "TOOL_CONFLICT",
  FIELD_INVALID: "FIELD_INVALID",
  GATEWAY_NOT_FOUND: "GATEWAY_NOT_FOUND",
  GATEWAY_GROUP_INVALID: "GATEWAY_GROUP_INVALID",
  LOGIN_MODE_UNSUPPORTED: "LOGIN_MODE_UNSUPPORTED",
} as const;

export interface Issue {
  code: keyof typeof issueCodes;
  severity: "error" | "warning";
  details: Record<string, unknown>;
}
