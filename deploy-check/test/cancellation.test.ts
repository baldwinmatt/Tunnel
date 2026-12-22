import { describe, expect, it } from "vitest";
import { measureCancellation } from "../lib/cancellation.ts";

describe("measureCancellation", () => {
  it("measures from the change to the end", () => {
    expect(measureCancellation({ changedAt: 1000, endedAt: 21_000, limitMs: 45_000 })).toEqual({
      ok: true,
      endedAfterMs: 20_000,
    });
  });

  it("fails a stream still running when measurement stops", () => {
    expect(
      measureCancellation({ changedAt: 0, endedAt: undefined, limitMs: 45_000 }),
    ).toMatchObject({ ok: false });
  });

  it("fails a stream that ended before the change", () => {
    const result = measureCancellation({ changedAt: 5000, endedAt: 4000, limitMs: 45_000 });
    expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/before the change/) });
  });

  it("fails a late end", () => {
    expect(measureCancellation({ changedAt: 0, endedAt: 50_000, limitMs: 45_000 })).toMatchObject({
      ok: false,
    });
  });
});
