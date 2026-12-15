export interface SecretRef {
  readonly $secretRef: string;
  readonly issuerPluginId: string;
}

export type SecretValue = string | SecretRef;

export function isSecretRef(value: unknown): value is SecretRef {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).$secretRef === "string" &&
    (value as Record<string, unknown>).$secretRef !== "" &&
    typeof (value as Record<string, unknown>).issuerPluginId === "string" &&
    (value as Record<string, unknown>).issuerPluginId !== ""
  );
}
