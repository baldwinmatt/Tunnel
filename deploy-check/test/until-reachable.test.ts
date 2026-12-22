import { afterEach, describe, expect, it, vi } from "vitest";
import { untilReachable } from "../checks/support.ts";
import type { Ctx } from "../lib/ctx.ts";

const ctxAnswering = (http: () => Promise<{ status: number }>) => ({ http }) as unknown as Ctx;

describe("untilReachable", () => {
  afterEach(() => vi.useRealTimers());

  it("succeeds once /echo answers 200 on a later poll", async () => {
    vi.useFakeTimers();
    const statuses = [404, 404, 200];
    const ctx = ctxAnswering(async () => ({ status: statuses.shift()! }));
    const outcome = untilReachable(ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toBeUndefined();
  });

  it("reports the error when the requests keep throwing", async () => {
    vi.useFakeTimers();
    const ctx = ctxAnswering(async () => {
      throw new Error("socket hang up");
    });
    const outcome = untilReachable(ctx, 10_000);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await outcome).toBe("failed: socket hang up");
  });
});
