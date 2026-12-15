export const HIKOO_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED_HIKOO_IDS = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export function isValidHikooId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    HIKOO_ID_PATTERN.test(value) &&
    !RESERVED_HIKOO_IDS.test(value)
  );
}
