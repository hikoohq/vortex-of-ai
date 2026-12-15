import type { Readable, Writable } from "node:stream";
import { unavailable } from "@hikoo-core/ai-law-contracts";

export interface LineTransportOptions {
  input: Readable;
  output: Writable;
  maxLineBytes?: number;
  onClose?: () => void;
}

const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

export class LineTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly maxLineBytes: number;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();
  private readonly chunks: string[] = [];
  private bufferedBytes = 0;
  private droppingOversized = false;
  private closed = false;

  constructor(options: LineTransportOptions) {
    this.input = options.input;
    this.output = options.output;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    if (options.onClose) this.closeListeners.add(options.onClose);

    this.input.setEncoding("utf8");
    this.input.on("data", (chunk: string) => this.handleChunk(chunk));
    this.input.once("end", () => this.handleClose());
    this.input.once("close", () => this.handleClose());
    this.input.once("error", (error: Error) => this.handleClose(error));
    this.output.once("error", (error: Error) => this.handleClose(error));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  send(message: unknown): void {
    if (this.closed) {
      throw unavailable("LineTransport is closed.");
    }
    const line = `${JSON.stringify(message)}\n`;
    this.output.write(line);
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    if (this.closed) return;
    this.handleClose();
    try {
      this.output.end();
    } catch {
      // ignore
    }
  }

  private handleChunk(chunk: string): void {
    let start = 0;
    while (!this.closed && start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const complete = newline !== -1;
      const end = complete ? newline : chunk.length;
      if (this.droppingOversized) {
        this.droppingOversized = !complete;
        start = end + 1;
        continue;
      }

      const segment = chunk.slice(start, end);
      start = end + 1;
      const bytes = Buffer.byteLength(segment);
      if (this.bufferedBytes + bytes > this.maxLineBytes) {
        this.chunks.length = 0;
        this.bufferedBytes = 0;
        this.droppingOversized = !complete;
        console.warn("[tide-core:transport] Skipped incoming JSON line exceeding maxLineBytes.");
        continue;
      }
      if (!complete) {
        this.chunks.push(segment);
        this.bufferedBytes += bytes;
        return;
      }

      let line = segment;
      if (this.chunks.length > 0) {
        this.chunks.push(segment);
        line = this.chunks.join("");
        this.chunks.length = 0;
        this.bufferedBytes = 0;
      }
      if (line.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(line);
          for (const listener of this.messageListeners) {
            listener(parsed);
          }
        } catch {
          // Ignore non-JSON diagnostic lines on stdout.
        }
      }
    }
  }

  private handleClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    this.droppingOversized = false;
    for (const listener of this.closeListeners) {
      listener(error);
    }
    this.messageListeners.clear();
    this.closeListeners.clear();
  }
}
