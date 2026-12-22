import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RESERVED_NAMES } from "../src/hosts.ts";

describe("reserved names", () => {
  it("match spec/reserved-names.json, so the copies cannot drift silently", () => {
    const shared: string[] = JSON.parse(
      readFileSync(new URL("../../../spec/reserved-names.json", import.meta.url), "utf8"),
    );
    expect([...RESERVED_NAMES].sort()).toEqual([...shared].sort());
  });
});
