import { describe, expect, it } from "vitest";
import { AREAS, parseRunArgs } from "../lib/args.ts";

describe("parseRunArgs", () => {
  it("runs every area by default", () => {
    expect(parseRunArgs([])).toEqual({ only: [...AREAS], fast: false, list: false });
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
    expect(parseRunArgs(["--fast", "--list"])).toMatchObject({ fast: true, list: true });
  });

  it("no longer accepts the prompts and gates of the attended run", () => {
    expect(() => parseRunArgs(["--yes"])).toThrow(/--yes/);
    expect(() => parseRunArgs(["--slow"])).toThrow(/--slow/);
  });
});
