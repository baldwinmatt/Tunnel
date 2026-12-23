import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { downloadUnderCap } from "../checks/streams.ts";
import { patternBytes } from "../fixture/origin.ts";
import type { Ctx } from "../lib/ctx.ts";

const UNDER_CAP_BYTES = 9_500_000;

/** A response body; `drain` reads `complete` as the HTTP client sets it once the whole message arrived. */
const body = (bytes: number, complete: boolean) =>
  Object.assign(Readable.from([patternBytes(0, bytes)]), { complete });

function ctxServing(bodies: Readable[]): { ctx: Ctx; opened: () => number } {
  let opened = 0;
  const ctx = {
    stream: async () => ({ stream: bodies[opened++]!, startedAt: performance.now() }),
  } as unknown as Ctx;
  return { ctx, opened: () => opened };
}

describe("downloadUnderCap", () => {
  it("stops at the first intact transfer", async () => {
    const { ctx, opened } = ctxServing([body(3_198_976, false), body(UNDER_CAP_BYTES, true)]);
    const { intact, attempts } = await downloadUnderCap(ctx);
    expect(intact.bytes).toBe(UNDER_CAP_BYTES);
    expect(attempts).toBe(2);
    expect(opened()).toBe(2);
  });

  it("gives up after three cut transfers and returns the last", async () => {
    const { ctx } = ctxServing([body(1_000, false), body(2_000, false), body(3_000, false)]);
    const { intact, attempts } = await downloadUnderCap(ctx);
    expect(attempts).toBe(3);
    expect(intact.bytes).toBe(3_000);
  });
});
