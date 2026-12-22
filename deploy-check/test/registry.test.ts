import { describe, expect, it } from "vitest";
import { parseTunnelItem, tunnelKey } from "../lib/registry.ts";

describe("parseTunnelItem", () => {
  it("reads presence from a DynamoDB get-item result", () => {
    const item = parseTunnelItem({
      Item: {
        pk: { S: "TUNNEL#demo" },
        generation: { S: "abc" },
        state: { S: "ready" },
        leaseExpiresAt: { N: "1700000090" },
        visitors: { SS: ["a@example.test"] },
      },
    });
    expect(item).toEqual({
      generation: "abc",
      state: "ready",
      leaseExpiresAt: 1700000090,
      visitors: ["a@example.test"],
    });
  });

  it("returns undefined when the name is not claimed", () => {
    expect(parseTunnelItem({})).toBeUndefined();
  });

  it("returns an item without presence as cleared", () => {
    expect(parseTunnelItem({ Item: { pk: { S: "TUNNEL#demo" } } })).toEqual({
      generation: undefined,
      state: undefined,
      leaseExpiresAt: undefined,
      visitors: [],
    });
  });
});

describe("tunnelKey", () => {
  it("has the registry schema's key shape", () => {
    expect(JSON.parse(tunnelKey("demo"))).toEqual({ pk: { S: "TUNNEL#demo" } });
  });
});
