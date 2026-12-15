import { randomUUID } from "node:crypto";
import { stringify } from "yaml";
import {
  failedPrecondition, invalidArgument, type HarnessTurnResult, type HistorianDistillDraft, type HistorianDistillProgress,
  type HistorianDistillRequest, type HistorianJobSnapshot, type HistorianJobStarted, type HistorianJobSummary,
  type HistorianSource, type HistorianSourceKind, type KnowledgeFrontmatter, type PluginHostBridge,
} from "@hikoo-core/ai-law-contracts";

type HistorianHost = Pick<PluginHostBridge, "callCapability">;
type OnProgress = (progress: HistorianDistillProgress) => void;
interface HistorianBatch { text: string; sourceIds: Set<string> }

function batches(sources: HistorianSource[], limit: number): HistorianBatch[] {
  const result: HistorianBatch[] = [];
  let current: HistorianBatch = { text: "", sourceIds: new Set() };
  for (const source of sources) {
    if (!source || typeof source.id !== "string" || typeof source.title !== "string" || typeof source.content !== "string")
      throw invalidArgument("Expected a Historian source ID, title, and content.");
    const heading = "[" + source.id + "] " + source.title + "\n";
    if (heading.length >= limit) throw invalidArgument("Historian batch limit is smaller than a source heading.");
    let rest = source.content;
    do {
      const capacity = limit - heading.length;
      let size = Math.min(capacity, rest.length);
      if (size < rest.length) {
        const newline = rest.lastIndexOf("\n", size - 1);
        if (newline >= size / 2) size = newline + 1;
      }
      const chunk = heading + rest.slice(0, size);
      if (current.text && current.text.length + 2 + chunk.length > limit) {
        result.push(current);
        current = { text: "", sourceIds: new Set() };
      }
      current.text += (current.text ? "\n\n" : "") + chunk;
      current.sourceIds.add(source.id);
      rest = rest.slice(size);
    } while (rest.length > 0);
  }
  if (current.text) result.push(current);
  return result;
}

function deriveSourceKind(request: HistorianDistillRequest): HistorianSourceKind {
  if (request.sourceKind) return request.sourceKind;
  if (request.sources.some((source) => source.kind === "session")) return "echoes";
  if (request.workspaceId) return "workspace";
  return "manual";
}

function prepareDistill(request: HistorianDistillRequest) {
  const cwd = request?.cwd ?? request?.defaultCwd;
  const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
  if (!request || !nonempty(cwd) || !nonempty(request.instruction) ||
      !Array.isArray(request.sources) || !request.sources.length)
    throw invalidArgument("Historian requires an instruction, a working directory, and sources.");
  const { identityId, harnessId } = request;
  if ((identityId === undefined) === (harnessId === undefined) || !nonempty(identityId ?? harnessId))
    throw invalidArgument("Historian requires exactly one identity or harness.");
  if (!["global", "workspace", "repo"].includes(request.targetTier)) throw invalidArgument("Invalid knowledge tier.");
  if (request.sourceKind !== undefined && !["workspace", "echoes", "manual"].includes(request.sourceKind))
    throw invalidArgument("Invalid historian source kind.");
  const limit = request.maxChunkChars ?? 24_000;
  if (!Number.isSafeInteger(limit) || limit < 1) throw invalidArgument("Invalid Historian batch size.");
  return { request, cwd, chunks: batches(request.sources, limit) };
}

async function produceDraft(
  host: HistorianHost, { request, cwd, chunks }: ReturnType<typeof prepareDistill>, onProgress?: OnProgress, signal?: AbortSignal,
): Promise<HistorianDistillDraft> {
  const batchCount = chunks.length;
  const batched = batchCount > 1;
  const run = async (phase: HistorianDistillProgress["phase"], input: string) => {
    signal?.throwIfAborted();
    const { id: sessionId } = await host.callCapability<{ id: string }>("harness.runtime", "sessions.open", {
      ...(request.identityId ? { identity: request.identityId } : { harness: request.harnessId }), cwd, omitTools: true,
    });
    let closing: Promise<unknown> | undefined;
    const close = () => closing ??= host.callCapability("harness.runtime", "harness.closeSession", { sessionId });
    const onAbort = () => { void close().catch(() => {}); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      signal?.throwIfAborted();
      const text = `<!-- tier:${request.targetTier} -->\n<!-- phase:${phase} -->\n${request.instruction}\n\n${input}`;
      const reply = await host.callCapability<HarnessTurnResult>("harness.runtime", "harness.send", { sessionId, text });
      signal?.throwIfAborted();
      if (!reply.accepted || !reply.complete || reply.error || !reply.text?.trim())
        throw failedPrecondition(reply.error || "Historian did not return a complete draft.");
      return reply.text.trim();
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await close();
    }
  };
  const evidence: string[] = [];
  if (batched) {
    for (const [index, chunk] of chunks.entries()) {
      onProgress?.({ phase: "extracting", batchIndex: index + 1, batchCount, message: "提取关键证据" });
      const sources = [...chunk.sourceIds].map((id) => `[${id}]`).join(" ");
      evidence.push(sources + "\n" + await run("extracting", chunk.text));
    }
  }
  onProgress?.({ phase: "synthesizing", batchIndex: batchCount, batchCount, message: "汇总 Markdown 草稿" });
  const draft = await run("synthesizing", batched ? evidence.join("\n\n") : chunks[0].text);
  const body = draft.replace(/^\x60{3}(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i, "$1")
    .replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, "").trim();
  if (!body) throw failedPrecondition("Historian did not return Markdown content.");
  const title = /^#[ \t]+([^\r\n]+)/m.exec(body)?.[1].trim() || request.topic?.trim() || "忆庭纪要";
  const fileName = Array.from(title.replace(/[^\p{L}\p{N} ._-]+/gu, "-").trim()).slice(0, 80).join("")
    .replace(/^[. ]+|[. ]+$/g, "");
  const providers = [...new Set(request.sources.flatMap((source) => source.provider ? [source.provider] : []))];
  const sessions = [...new Set(request.sources.filter((source) => source.kind === "session").map((source) => source.id))];
  const frontmatter: KnowledgeFrontmatter = {
    source: deriveSourceKind(request),
    createdAt: new Date().toISOString(),
    ...(providers.length === 1 ? { provider: providers[0] } : {}),
    ...(sessions.length ? { sessions } : {}),
    ...(request.topic ? { topic: request.topic } : {}),
  };
  return {
    suggestedFileName: (fileName || "historian") + ".md",
    title, frontmatter, markdown: "---\n" + stringify(frontmatter) + "---\n\n" + body + "\n",
    sourceCount: request.sources.length, batched, batchCount,
  };
}

export async function distillWithHistorian(
  host: HistorianHost, request: HistorianDistillRequest, onProgress?: OnProgress,
): Promise<HistorianDistillDraft> {
  return produceDraft(host, prepareDistill(request), onProgress);
}

const MAX_RETAINED_JOBS = 50;

function summarizeJob(snapshot: HistorianJobSnapshot): HistorianJobSummary {
  const { draft, ...rest } = snapshot;
  return {
    ...rest,
    hasDraft: Boolean(draft),
    ...(draft?.title ? { draftTitle: draft.title } : {}),
  };
}

interface HistorianJob { snapshot: HistorianJobSnapshot; controller: AbortController }

export class HistorianJobRunner {
  private readonly jobs = new Map<string, HistorianJob>();

  constructor(private readonly host: HistorianHost, private readonly onUpdate?: (snapshot: HistorianJobSnapshot) => void) {}

  start(request: HistorianDistillRequest): HistorianJobStarted {
    const prepared = prepareDistill(request);
    const jobId = randomUUID();
    const topic = request.topic?.trim();
    const job: HistorianJob = {
      snapshot: {
        jobId,
        state: "running",
        sourceKind: deriveSourceKind(request),
        targetTier: request.targetTier,
        ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
        ...(request.repoId ? { repoId: request.repoId } : {}),
        ...(topic ? { topic } : {}),
        startedAt: new Date().toISOString(),
      },
      controller: new AbortController(),
    };
    this.jobs.set(jobId, job);
    this.prune();
    setImmediate(async () => {
      if (job.controller.signal.aborted) return;
      try {
        const draft = await produceDraft(this.host, prepared, (progress) => this.update(job, { progress }), job.controller.signal);
        this.update(job, { state: "ready", draft, finishedAt: new Date().toISOString() });
      } catch (error) {
        this.update(job, { state: "failed", error: error instanceof Error ? error.message : String(error), finishedAt: new Date().toISOString() });
      }
    });
    return { started: true, jobId };
  }

  get(jobId: string): HistorianJobSnapshot | undefined { return this.jobs.get(jobId)?.snapshot; }

  list(): HistorianJobSummary[] {
    return Array.from(this.jobs.values())
      .reverse()
      .map((job) => summarizeJob(job.snapshot));
  }

  cancel(jobId: string): HistorianJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    if (job?.snapshot.state === "running") {
      job.controller.abort();
      this.update(job, { state: "cancelled", finishedAt: new Date().toISOString() });
    }
    return job?.snapshot;
  }

  dispose(): void { for (const id of this.jobs.keys()) this.cancel(id); }

  private prune(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.snapshot.state === "running") continue;
      this.jobs.delete(id);
    }
  }

  private update(job: HistorianJob, change: Partial<HistorianJobSnapshot>) {
    if (job.snapshot.state !== "running") return;
    job.snapshot = { ...job.snapshot, ...change };
    if (job.snapshot.state !== "running") this.prune();
    try { this.onUpdate?.(job.snapshot); } catch { /* The snapshot is still available via get(). */ }
  }
}
