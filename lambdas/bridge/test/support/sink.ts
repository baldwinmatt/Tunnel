import type { ResponseSink, ResponseStart } from "../../src/ports.ts";

/** Records what the Visitor would see. With `manualDrain` each write stays pending until `drainOne`. */
export class RecordingSink implements ResponseSink {
  head: ResponseStart | undefined;
  chunks: Uint8Array[] = [];
  ended = false;
  destroyed = false;
  /** Makes every write fail, as a write to a connection the Visitor has already dropped does. */
  failWrites = false;
  private pending: (() => void)[] = [];
  private closeListeners: (() => void)[] = [];
  private blockedWrites: { chunk: Uint8Array; resolve: () => void }[] = [];

  constructor(private readonly options: { manualDrain?: boolean } = {}) {}

  start(head: ResponseStart): void {
    this.head = head;
  }

  write(chunk: Uint8Array): Promise<void> {
    if (this.failWrites) return Promise.reject(new Error("write failed"));
    if (!this.options.manualDrain) {
      this.chunks.push(chunk);
      return Promise.resolve();
    }
    return new Promise((resolve) => this.blockedWrites.push({ chunk, resolve }));
  }

  /** Completes the oldest pending write, as the runtime would when the bytes leave the process. */
  drainOne(): void {
    const next = this.blockedWrites.shift();
    if (!next) return;
    this.chunks.push(next.chunk);
    next.resolve();
  }

  pendingWrites(): number {
    return this.blockedWrites.length;
  }

  end(): void {
    this.ended = true;
    this.closeListeners.forEach((listener) => listener());
  }

  destroy(): void {
    this.destroyed = true;
    this.closeListeners.forEach((listener) => listener());
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  /** The Visitor's browser went away. */
  viewerLeaves(): void {
    this.closeListeners.forEach((listener) => listener());
  }

  body(): Buffer {
    return Buffer.concat(this.chunks);
  }

  text(): string {
    return this.body().toString("utf8");
  }
}
