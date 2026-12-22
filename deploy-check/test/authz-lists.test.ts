import { describe, expect, it } from "vitest";
import { lists } from "../checks/authz-changes.ts";
import type { Ctx } from "../lib/ctx.ts";

const ctxPrinting = (stdout: string, code = 0) =>
  ({ cli: async () => ({ code, stdout, stderr: "boom" }) }) as unknown as Ctx;

/** Output as written by `allow_ls` and `visitors_ls` in crates/tunnel-cli/src/commands.rs. */
describe("lists", () => {
  it("finds an address on its own line", async () => {
    const ctx = ctxPrinting("a@example.test\nvisitor@example.test\n");
    expect(await lists(ctx, ["allow", "ls"], "visitor@example.test")).toBe(true);
  });

  it("does not match a longer address or the empty-list notices", async () => {
    expect(
      await lists(ctxPrinting("xvisitor@example.test\n"), ["allow", "ls"], "visitor@example.test"),
    ).toBe(false);
    expect(
      await lists(
        ctxPrinting("(the Allow-list is empty)\n"),
        ["allow", "ls"],
        "visitor@example.test",
      ),
    ).toBe(false);
    expect(
      await lists(ctxPrinting("(no visitors)\n"), ["visitors", "ls"], "visitor@example.test"),
    ).toBe(false);
  });

  it("throws when the command fails, so a failure is not read as absent", async () => {
    await expect(lists(ctxPrinting("", 1), ["allow", "ls"], "a@example.test")).rejects.toThrow(
      /boom/,
    );
  });
});
