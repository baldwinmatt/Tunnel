import { describe, expect, it, vi } from "vitest";
import { runCapacity } from "../capacity.ts";
import type { Ctx } from "../lib/ctx.ts";

function brokenCtx(forgetSessions = vi.fn()): Ctx {
  const failure = () => Promise.reject(new Error("connection refused"));
  return {
    serving: () => Promise.resolve({ cli: { lines: [] }, fixture: {} }),
    stream: failure,
    http: failure,
    say: vi.fn(),
    forgetSessions,
  } as unknown as Ctx;
}

describe("runCapacity when every request fails", () => {
  it("reports each scenario as failed with the error, and does not throw or leave a rejection behind", async () => {
    const forgetSessions = vi.fn();
    const reports = await runCapacity(brokenCtx(forgetSessions), {
      slotsFreeWaitMs: 1,
      stableWaitMs: 1,
    });
    expect(reports).toHaveLength(4);
    expect(forgetSessions).toHaveBeenCalledTimes(4);
    for (const report of reports) {
      expect(report.verdict.pass).toBe(false);
      expect(report.verdict.failures.join(" ")).toMatch(
        /connection refused|short-request|transfer\(s\)|opened|slots were not|accepted consistently/,
      );
    }
    // Let any stray rejection surface; vitest fails the run on an unhandled one.
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});
