import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/**
 * The Bridge cannot see a Visitor leave, and a chatty `count=0` stream never trips its 120 s idle
 * ceiling, so one a check abandons holds a CLI slot for 880 s and fails every slot check after it.
 * These are the only checks that open one, and each ends it through the stack (cancel or cut).
 */
describe("endless SSE streams in checks", () => {
  it.each([
    ["checks/streams.ts", 1],
    ["checks/authz-changes.ts", 1],
    ["checks/kill-switch.ts", 1],
  ])("%s opens only the endless streams it ends itself", (file, expected) => {
    expect(read(file).match(/\/sse\?count=0/g)?.length ?? 0).toBe(expected);
  });

  it("keeps the edge-errors held stream finite", () => {
    expect(read("checks/edge-errors.ts")).not.toMatch(/\/sse\?count=0/);
  });
});
