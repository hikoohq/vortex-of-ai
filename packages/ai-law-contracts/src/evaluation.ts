export type EvaluationFeatureMode = "coming-soon" | "enabled";

export const EVALUATION_FEATURE_MODE: EvaluationFeatureMode = "coming-soon";
export const EVALUATION_COMING_SOON_CODE = "EVALUATION_COMING_SOON" as const;

export function isEvaluationFeatureEnabled(mode: EvaluationFeatureMode = EVALUATION_FEATURE_MODE): boolean {
  return mode === "enabled";
}
