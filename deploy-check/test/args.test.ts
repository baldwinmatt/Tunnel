import { describe, expect, it } from "vitest";
import { AREAS, parseRunArgs } from "../lib/args.ts";

describe("parseRunArgs", () => {
  it("runs every area by default", () => {
    expect(parseRunArgs([])).toEqual({ only: [...AREAS], yes: false, slow: false, list: false });
  });

  it("narrows to the named areas", () => {
    expect(parseRunArgs(["--only", "ingress", "--only", "kill-switch"]).only).toEqual([
      "ingress",
      "kill-switch",
    ]);
    expect(parseRunArgs(["--only=streams"]).only).toEqual(["streams"]);
  });

  it("rejects an unknown area and names the valid ones", () => {
    expect(() => parseRunArgs(["--only", "nope"])).toThrow(/nope.*baseline/s);
  });

  it("rejects a missing value and an unknown flag", () => {
    expect(() => parseRunArgs(["--only"])).toThrow(/--only/);
    expect(() => parseRunArgs(["--frobnicate"])).toThrow(/--frobnicate/);
  });

  it("reads the flags", () => {
    expect(parseRunArgs(["--yes", "--slow", "--list"])).toMatchObject({
      yes: true,
      slow: true,
      list: true,
    });
  });
});
