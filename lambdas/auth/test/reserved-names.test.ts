import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RESERVED_NAMES } from "../src/hosts.ts";

describe("reserved names", () => {
  it("match the CLI's list, so the copies cannot drift silently", () => {
    const source = readFileSync(
      new URL("../../../crates/tunnel-cli/src/names.rs", import.meta.url),
      "utf8",
    );
    const constant = /const RESERVED: \[&str; \d+\] = \[([^\]]*)\]/.exec(source)?.[1];
    expect(constant).toBeDefined();
    const cliNames = [...constant!.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect([...RESERVED_NAMES].sort()).toEqual(cliNames.sort());
  });
});
