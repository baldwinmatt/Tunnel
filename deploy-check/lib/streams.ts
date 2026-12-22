import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { patternBytes } from "../fixture/origin.ts";

export interface Drained {
  bytes: number;
  sha256: string;
  chunkAtMs: number[];
  endedAtMs: number;
  /** True only when the whole message arrived with no transport error: the cut at 880 s ends this way. */
  completed: boolean;
  error: string | undefined;
}

/** Reads a response to its end or failure, timing each chunk from `startedAt` (a `performance.now()` value). */
export async function drain(stream: IncomingMessage, startedAt: number): Promise<Drained> {
  const hash = createHash("sha256");
  const chunkAtMs: number[] = [];
  let bytes = 0;
  let error: string | undefined;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      hash.update(chunk);
      bytes += chunk.length;
      chunkAtMs.push(Math.round(performance.now() - startedAt));
    }
  } catch (thrown) {
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  return {
    bytes,
    sha256: hash.digest("hex"),
    chunkAtMs,
    endedAtMs: Math.round(performance.now() - startedAt),
    completed: error === undefined && stream.complete,
    error,
  };
}

const PATTERN_CHUNK = 1024 * 1024;

export function patternDigest(total: number): string {
  const hash = createHash("sha256");
  for (let offset = 0; offset < total; offset += PATTERN_CHUNK) {
    hash.update(patternBytes(offset, Math.min(PATTERN_CHUNK, total - offset)));
  }
  return hash.digest("hex");
}
