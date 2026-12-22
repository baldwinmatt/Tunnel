import { describe, expect, it } from "vitest";
import { PRE_TOKEN_GENERATION_SOURCE } from "../lib/identity-trigger.ts";

const CLI_CLIENT = "cli-client-id";
const WEB_CLIENT = "web-client-id";

type Handler = (event: unknown) => Promise<unknown>;

function load(ownerEmail = "owner@example.test"): { handler: Handler; reads: number[] } {
  const reads: number[] = [];
  class SSMClient {
    async send() {
      reads.push(1);
      return { Parameter: { Value: CLI_CLIENT } };
    }
  }
  class GetParameterCommand {}
  const exports: { handler?: Handler } = {};
  new Function("require", "process", "exports", PRE_TOKEN_GENERATION_SOURCE)(
    () => ({ SSMClient, GetParameterCommand }),
    { env: { OWNER_EMAIL: ownerEmail, CLI_CLIENT_PARAMETER: "/tunnel/x" } },
    exports,
  );
  return { handler: exports.handler!, reads };
}

const event = (clientId: string, attributes: Record<string, unknown>) => ({
  callerContext: { clientId },
  request: { userAttributes: attributes },
});

describe("pre token generation trigger", () => {
  it("lets the Owner's verified email get a CLI token, in either spelling of verified", async () => {
    const { handler } = load();
    for (const verified of ["true", true]) {
      const owner = event(CLI_CLIENT, { email: "Owner@Example.test", email_verified: verified });
      expect(await handler(owner)).toBe(owner);
    }
  });

  it("refuses any other email on the CLI client", async () => {
    const { handler } = load();
    await expect(
      handler(event(CLI_CLIENT, { email: "stranger@example.test", email_verified: "true" })),
    ).rejects.toThrow("not allowed");
  });

  it("refuses the Owner's address when it is not verified or the attribute is missing", async () => {
    const { handler } = load();
    for (const attributes of [
      { email: "owner@example.test", email_verified: "false" },
      { email: "owner@example.test", email_verified: false },
      { email: "owner@example.test" },
      { email_verified: "true" },
      {},
    ]) {
      await expect(handler(event(CLI_CLIENT, attributes))).rejects.toThrow("not allowed");
    }
  });

  it("refuses a lookalike that only lowercases to the Owner's address", async () => {
    const { handler } = load("kim@example.test");
    const kelvinSign = "\u212a";
    expect(`${kelvinSign}im@example.test`.toLowerCase()).toBe("kim@example.test");
    for (const email of [
      `${kelvinSign}im@example.test`,
      "kim@example.test\u0000",
      " kim@example.test",
    ]) {
      await expect(handler(event(CLI_CLIENT, { email, email_verified: "true" }))).rejects.toThrow(
        "not allowed",
      );
    }
    const owner = event(CLI_CLIENT, { email: "KIM@example.test", email_verified: "true" });
    expect(await handler(owner)).toBe(owner);
  });

  it("does nothing for the web client, whoever signs in", async () => {
    const { handler } = load();
    const visitor = event(WEB_CLIENT, { email: "visitor@example.test", email_verified: "false" });
    expect(await handler(visitor)).toBe(visitor);
  });

  it("reads the client id once per container", async () => {
    const { handler, reads } = load();
    await handler(event(WEB_CLIENT, {}));
    await handler(event(WEB_CLIENT, {}));
    expect(reads).toHaveLength(1);
  });
});
