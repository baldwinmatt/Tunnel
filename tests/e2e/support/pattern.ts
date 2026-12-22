import { createHash } from "node:crypto";

const BLOCK_BYTES = 1024 * 1024;

/** Deterministic, non-repeating-looking bytes, so a download can be checked without keeping it. */
export function patternBlock(index: number): Buffer {
  const block = Buffer.alloc(BLOCK_BYTES);
  let state = (index + 1) * 2654435761;
  for (let offset = 0; offset < BLOCK_BYTES; offset += 1) {
    state = (state * 1103515245 + 12345) >>> 0;
    block[offset] = state >>> 16;
  }
  return block;
}

export function patternDigest(blocks: number): string {
  const hash = createHash("sha256");
  for (let index = 0; index < blocks; index += 1) hash.update(patternBlock(index));
  return hash.digest("hex");
}

export function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
