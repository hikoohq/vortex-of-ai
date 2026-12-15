import { invalidArgument, isValidHikooId, VortexError } from "@hikoo-core/ai-law-contracts";
import { z, type ZodError, type ZodType } from "zod";
import { readJsonFile, writeJsonAtomic } from "./storage.js";

export { z };
export type { ZodError, ZodIssue, ZodType } from "zod";

export const hikooIdSchema = z
  .string()
  .refine(isValidHikooId, "Invalid Hikoo resource ID.");

export const nonEmptyStringSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "Expected a non-empty string.");

export function zodErrorToVortex(error: ZodError, label?: string): VortexError {
  const issues = error.issues.map((issue) => ({
    path: issue.path.map(String),
    message: issue.message,
    code: issue.code,
  }));
  const detail = issues
    .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
    .join("; ");
  const message = label
    ? `${label}: ${detail || "Invalid arguments."}`
    : detail || "Invalid arguments.";
  return invalidArgument(message, { issues });
}

export function parseWithSchema<T>(
  schema: ZodType<T>,
  input: unknown,
  label?: string,
): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw zodErrorToVortex(parsed.error, label);
  }
  return parsed.data;
}

export async function readJsonValidated<T>(
  filePath: string,
  schema: ZodType<T>,
): Promise<T | undefined>;
export async function readJsonValidated<T>(
  filePath: string,
  schema: ZodType<T>,
  fallback: T,
): Promise<T>;
export async function readJsonValidated<T>(
  filePath: string,
  schema: ZodType<T>,
  fallback?: T,
): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readJsonFile<unknown>(filePath);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw invalidArgument(`Invalid JSON in ${filePath}: ${error.message}`);
    }
    throw error;
  }
  if (raw === undefined) {
    return fallback;
  }
  return parseWithSchema(schema, raw, filePath);
}

export async function writeJsonValidated<T>(
  filePath: string,
  schema: ZodType<T>,
  value: T,
  options?: { mode?: number },
): Promise<T> {
  const parsed = parseWithSchema(schema, value, filePath);
  await writeJsonAtomic(filePath, parsed, options);
  return parsed;
}
