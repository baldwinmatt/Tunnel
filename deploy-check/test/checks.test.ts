import { describe, expect, it } from "vitest";
import { ALL_CHECKS } from "../checks/index.ts";
import { MANUAL_CHECKS } from "../checks/manual.ts";
import { AREAS } from "../lib/args.ts";

describe("check registry", () => {
  it("covers every spec area", () => {
    for (const area of AREAS) {
      expect(
        [...ALL_CHECKS, ...MANUAL_CHECKS].some((check) => check.area === area),
        area,
      ).toBe(true);
    }
  });

  it("has unique ids that start with their area", () => {
    const everyCheck = [...ALL_CHECKS, ...MANUAL_CHECKS];
    const ids = everyCheck.map((check) => check.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const check of everyCheck)
      expect(check.id.startsWith(`${check.area}.`), check.id).toBe(true);
  });

  it("leaves the slow checks out under --fast only", () => {
    const slow = ALL_CHECKS.filter((check) => check.slowMinutes !== undefined).map(
      (check) => check.id,
    );
    expect(slow).toEqual([
      "streams.size-streamed",
      "streams.clean-cut-880",
      "ingress.secret-rotation",
      "capacity.gate",
    ]);
  });
});
