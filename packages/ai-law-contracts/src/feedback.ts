import type { EmbeddedViewBounds, ShellBookmarkPageId, ShellCapturedViewImage } from "./shell.js";

export const FEEDBACK_CATEGORIES = ["bug", "performance", "ux", "feature", "other"] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
export type FeedbackOriginPageId = ShellBookmarkPageId | "catalog" | "unknown";
export type FeedbackPublicIssueStatus = "created" | "skipped" | "failed";

export interface FeedbackAttachmentInput {
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  dataUrl: string;
}

export interface FeedbackDiagnosticsPlugin {
  id: string;
  version?: string;
  source: "installed" | "bundled";
  state: string;
  signature_status: string;
}

export interface FeedbackDiagnostics {
  app: { name: string; version: string; build?: string };
  environment: {
    os: "macos" | "windows" | "linux";
    os_version: string;
    arch: string;
    electron_version: string;
    node_version: string;
    locale: string;
    theme: string;
    window_frame: string;
  };
  origin_page_id: FeedbackOriginPageId;
  plugins: FeedbackDiagnosticsPlugin[];
  recent_shell_events?: string[];
  collected_at: string;
}

export interface FeedbackCaptureSnapshot {
  capturedAt: string;
  originPageId: FeedbackOriginPageId;
  viewport: { width: number; height: number };
  shell: ShellCapturedViewImage | null;
  embedded: { viewId: string; image: ShellCapturedViewImage; bounds: EmbeddedViewBounds } | null;
  degraded: boolean;
}

export interface FeedbackPrefillPayload {
  originPageId: FeedbackOriginPageId;
  capture: FeedbackCaptureSnapshot;
}

export interface FeedbackEndpointStatus {
  configured: boolean;
  mode: "online" | "offline-only";
  displayOrigin?: string;
}

export interface SecretaryFeedbackSubmitParams {
  category: FeedbackCategory;
  description: string;
  originPageId?: FeedbackOriginPageId;
  includeDiagnostics?: boolean;
  publishPublicIssue?: boolean;
  /** Host-supplied key reused when retrying the same approved request. */
  idempotencyKey?: string;
}

export interface FeedbackSubmitRequest {
  category: FeedbackCategory;
  description: string;
  contact?: string;
  originPageId: FeedbackOriginPageId;
  attachments: FeedbackAttachmentInput[];
  includeDiagnostics: boolean;
  diagnostics?: FeedbackDiagnostics;
  idempotencyKey?: string;
  /** Explicit opt-in to publish a server-redacted summary to hikoohq/hikoo Issues. Defaults to false. */
  publishPublicIssue?: boolean;
}

export interface FeedbackSubmitSuccess {
  ok: true;
  id: string;
  ticket_no: string;
  status: string;
  attachments_count: number;
  created_at: string;
  publicIssueStatus?: FeedbackPublicIssueStatus;
  publicIssueUrl?: string;
  publicIssueNumber?: number;
}

export interface FeedbackSubmitFailure {
  ok: false;
  code: "ENDPOINT_UNCONFIGURED" | "NETWORK_ERROR" | "TIMEOUT" | "RATE_LIMITED" |
    "SERVER_ERROR" | "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE";
  message: string;
  status?: number;
  retryAfterSeconds?: number;
  suggestOfflineExport: boolean;
}

export type FeedbackSubmitResult = FeedbackSubmitSuccess | FeedbackSubmitFailure;

export interface FeedbackExportResult {
  canceled: boolean;
  filePath?: string;
}

export interface FeedbackPickImagesResult {
  images: FeedbackAttachmentInput[];
  skipped: string[];
}
