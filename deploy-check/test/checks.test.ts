import { describe, expect, it } from "vitest";
import { ALL_CHECKS } from "../checks/index.ts";
import { AREAS } from "../lib/args.ts";

describe("check registry", () => {
  it("covers every spec area", () => {
    for (const area of AREAS) {
      expect(
        ALL_CHECKS.some((check) => check.area === area),
        area,
      ).toBe(true);
    }
  });

  it("has unique ids that start with their area", () => {
    const ids = ALL_CHECKS.map((check) => check.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const check of ALL_CHECKS)
      expect(check.id.startsWith(`${check.area}.`), check.id).toBe(true);
  });

  it("keeps the slow checks behind --slow", () => {
    const slow = ALL_CHECKS.filter((check) => check.slowMinutes !== undefined).map(
      (check) => check.id,
    );
    expect(slow).toEqual([
      "streams.size-streamed",
      "streams.clean-cut-880",
      "ingress.secret-rotation",
    ]);
  });
});
