import { afterEach, describe, expect, it, vi } from "vitest";
import { untilSlotsFree, untilStable, warmUpBridge } from "../checks/support.ts";
import type { Ctx } from "../lib/ctx.ts";

const reply = (status: number, elapsedMs = 10) => ({ status, elapsedMs });
const ctxWith = (http: () => Promise<unknown>) => ({ http }) as unknown as Ctx;

describe("untilSlotsFree", () => {
  afterEach(() => vi.useRealTimers());

  it("succeeds once a whole burst is served, after a slot was still held", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const ctx = ctxWith(async () => reply(calls++ === 0 ? 503 : 200));
    const outcome = untilSlotsFree(ctx, 60_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await outcome).toBeUndefined();
  });

  it("reports what the last burst saw when a slot is never released", async () => {
    vi.useFakeTimers();
    const ctx = ctxWith(async () => reply(503));
    const outcome = untilSlotsFree(ctx, 10_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toMatch(/503.*\d+ of \d+ bursts were refused/);
  });
});

describe("untilStable", () => {
  afterEach(() => vi.useRealTimers());

  it("restarts the count at a refusal and succeeds after enough 200s in a row", async () => {
    vi.useFakeTimers();
    const statuses = [200, 200, 401, 200, 200, 200];
    const ctx = ctxWith(async () => reply(statuses.shift() ?? 200));
    const outcome = untilStable(ctx, { consecutive: 3, timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await outcome).toBeUndefined();
    expect(statuses).toEqual([]);
  });

  it("names the last answer when requests never settle", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const ctx = ctxWith(async () => reply(calls++ % 2 === 0 ? 200 : 401));
    const outcome = untilStable(ctx, { consecutive: 3, timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(await outcome).toMatch(/401; never saw 3 consecutive 200s/);
  });
});

describe("untilSlotsFree with failing requests", () => {
  afterEach(() => vi.useRealTimers());

  it("does not count a thrown request as free", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const ctx = ctxWith(async () => {
      if (calls++ === 0) throw new Error("socket hang up");
      return reply(200);
    });
    const outcome = untilSlotsFree(ctx, 10_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBeUndefined();
    expect(calls).toBeGreaterThan(8);
  });
});

describe("warmUpBridge", () => {
  it("reports the cold busy page of the extra request", async () => {
    let calls = 0;
    const ctx = ctxWith(async () => (++calls <= 8 ? reply(200) : reply(503, 2_700)));
    expect(await warmUpBridge(ctx, 0)).toEqual({ coldBusyMs: 2_700 });
  });

  it("fails only when every warm-up request failed", async () => {
    const failing = ctxWith(async () => {
      throw new Error("reset");
    });
    expect(await warmUpBridge(failing, 0)).toEqual({
      failure: "every warm-up request failed: reset",
    });
    let calls = 0;
    const partly = ctxWith(async () => {
      if (calls++ === 0) throw new Error("reset");
      return reply(200);
    });
    expect((await warmUpBridge(partly, 0)).failure).toBeUndefined();
  });
});
