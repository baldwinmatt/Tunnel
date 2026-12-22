import { ConditionalCheckFailedException, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { describe, expect, it, vi } from "vitest";
import disconnectedEvent from "./fixtures/disconnected-event.json" with { type: "json" };
import { parseTunnelClientId } from "../src/client-id.ts";
import { createDynamoPresence } from "../src/dynamo-presence.ts";
import { handlePresenceEvent } from "../src/lifecycle.ts";
import type { LogLine, PresenceStore } from "../src/ports.ts";

const GENERATION = "0123456789abcdef0123456789abcdef";
const NEWER_GENERATION = "fedcba9876543210fedcba9876543210";

/** A table that applies the generation condition the way DynamoDB does. */
class FakeTable {
  items = new Map<string, Record<string, unknown>>();
  writes = 0;

  store: PresenceStore = {
    clearPresence: (name, generation) => {
      const item = this.items.get(`TUNNEL#${name}`);
      if (item?.generation !== generation) return Promise.resolve(false);
      this.writes += 1;
      for (const attribute of ["generation", "state", "leaseExpiresAt", "protocolVersion"]) {
        delete item[attribute];
      }
      return Promise.resolve(true);
    },
  };
}

function run(event: unknown, presence: PresenceStore) {
  const logs: LogLine[] = [];
  const done = handlePresenceEvent(event, { presence, log: (line) => logs.push(line) });
  return { done, logs };
}

describe("client id parsing", () => {
  it("takes the generation from the end, so hyphens in the name survive", () => {
    expect(parseTunnelClientId(`my-app-2-${GENERATION}`)).toEqual({
      name: "my-app-2",
      generation: GENERATION,
    });
  });

  it.each([
    ["a bridge id", "br_0123456789abcdef"],
    ["a bridge id shaped like a Tunnel id", `br_demo-${GENERATION}`],
    ["no generation", "demo"],
    ["a short generation", "demo-0123456789abcdef"],
    ["an uppercase generation", `demo-${GENERATION.toUpperCase()}`],
    ["a non-hex generation", `demo-${"g".repeat(32)}`],
    ["a long generation", `demo-${GENERATION}0`],
    ["no name", `-${GENERATION}`],
    ["a two-character name", `ab-${GENERATION}`],
    ["a name with a leading hyphen", `--demo-${GENERATION}`],
    ["a punycode name", `xn--demo-${GENERATION}`],
    ["a name with an underscore", `de_mo-${GENERATION}`],
    ["a name with a dot or slash", `de.mo-${GENERATION}`],
    ["a 33-character name", `${"a".repeat(33)}-${GENERATION}`],
    ["a newline", `demo-${GENERATION}\n`],
    ["an empty string", ""],
  ])("rejects %s", (_label, clientId) => {
    expect(parseTunnelClientId(clientId)).toBeUndefined();
  });
});

describe("presence event handling", () => {
  it("clears presence for the documented disconnected event", async () => {
    const clearPresence = vi.fn().mockResolvedValue(true);
    const { done, logs } = run(
      { ...disconnectedEvent, clientId: `demo-${GENERATION}` },
      {
        clearPresence,
      },
    );
    await done;
    expect(clearPresence).toHaveBeenCalledExactlyOnceWith("demo", GENERATION);
    expect(logs).toEqual([{ event: "presence_cleared", tunnel: "demo" }]);
  });

  it("logs presence_stale, not presence_cleared, when the generation no longer matches", async () => {
    const clearPresence = vi.fn().mockResolvedValue(false);
    const { done, logs } = run(
      { eventType: "disconnected", clientId: `demo-${GENERATION}` },
      { clearPresence },
    );
    await done;
    expect(logs).toEqual([{ event: "presence_stale", tunnel: "demo" }]);
  });

  it("ignores connected events and other event types", async () => {
    const clearPresence = vi.fn();
    for (const eventType of ["connected", "subscribed", "", undefined]) {
      await run({ clientId: `demo-${GENERATION}`, eventType }, { clearPresence }).done;
    }
    expect(clearPresence).not.toHaveBeenCalled();
  });

  it("does not throw on junk, and writes nothing", async () => {
    const clearPresence = vi.fn();
    const junk: unknown[] = [
      undefined,
      null,
      42,
      "disconnected",
      [],
      {},
      { eventType: "disconnected" },
      { eventType: "disconnected", clientId: 7 },
      { eventType: "disconnected", clientId: null },
      { eventType: "disconnected", clientId: ["demo", GENERATION] },
      { eventType: "disconnected", clientId: "br_0123456789abcdef" },
      { eventType: "disconnected", clientId: "x".repeat(100_000) },
    ];
    for (const event of junk)
      await expect(run(event, { clearPresence }).done).resolves.toBeUndefined();
    expect(clearPresence).not.toHaveBeenCalled();
  });

  it("never logs the client id of an event it ignores", async () => {
    const { done, logs } = run(
      { eventType: "disconnected", clientId: "hostile-id" },
      { clearPresence: vi.fn() },
    );
    await done;
    expect(JSON.stringify(logs)).not.toContain("hostile-id");
  });

  it.each([["cleared"], ["stale"]])(
    "logs only the Tunnel name for a %s disconnect, not the generation or event fields",
    async (outcome) => {
      const { done, logs } = run(disconnectedEvent, {
        clearPresence: () => Promise.resolve(outcome === "cleared"),
      });
      await done;
      expect(logs).toEqual([
        { event: outcome === "cleared" ? "presence_cleared" : "presence_stale", tunnel: "demo" },
      ]);
      const text = JSON.stringify(logs);
      for (const value of [
        GENERATION,
        disconnectedEvent.sessionIdentifier,
        disconnectedEvent.principalIdentifier,
        disconnectedEvent.clientId,
      ]) {
        expect(text).not.toContain(value);
      }
    },
  );

  it("clears the disconnecting generation and leaves the claim and visitor list", async () => {
    const table = new FakeTable();
    table.items.set("TUNNEL#demo", {
      claimedAt: "2026-01-01T00:00:00Z",
      visitors: ["a@example.test"],
      generation: GENERATION,
      state: "ready",
      leaseExpiresAt: 1,
      protocolVersion: 1,
    });
    await run({ eventType: "disconnected", clientId: `demo-${GENERATION}` }, table.store).done;
    expect(table.items.get("TUNNEL#demo")).toEqual({
      claimedAt: "2026-01-01T00:00:00Z",
      visitors: ["a@example.test"],
    });
  });

  it("does not clear a newer generation when a displaced CLI's disconnect arrives late", async () => {
    const table = new FakeTable();
    const item = {
      generation: NEWER_GENERATION,
      state: "ready",
      leaseExpiresAt: 9,
      protocolVersion: 1,
    };
    table.items.set("TUNNEL#demo", { ...item });
    await run({ eventType: "disconnected", clientId: `demo-${GENERATION}` }, table.store).done;
    expect(table.items.get("TUNNEL#demo")).toEqual(item);
    expect(table.writes).toBe(0);
  });

  it("does nothing for a name that is not claimed", async () => {
    const table = new FakeTable();
    await run({ eventType: "disconnected", clientId: `demo-${GENERATION}` }, table.store).done;
    expect(table.items.size).toBe(0);
  });
});

describe("DynamoDB presence store", () => {
  it("issues one conditional UpdateItem that removes exactly the presence attributes", async () => {
    const send = vi.fn().mockResolvedValue({});
    const applied = await createDynamoPresence({ send }, "table-x").clearPresence(
      "demo",
      GENERATION,
    );
    expect(applied).toBe(true);

    const command = send.mock.calls[0]![0] as UpdateItemCommand;
    expect(send).toHaveBeenCalledOnce();
    expect(command).toBeInstanceOf(UpdateItemCommand);
    expect(command.input).toEqual({
      TableName: "table-x",
      Key: { pk: { S: "TUNNEL#demo" } },
      UpdateExpression: "REMOVE #generation, #state, #leaseExpiresAt, #protocolVersion",
      ConditionExpression: "#generation = :generation",
      ExpressionAttributeNames: {
        "#generation": "generation",
        "#state": "state",
        "#leaseExpiresAt": "leaseExpiresAt",
        "#protocolVersion": "protocolVersion",
      },
      ExpressionAttributeValues: { ":generation": { S: GENERATION } },
    });
  });

  it("treats a failed condition (newer generation or missing item) as success", async () => {
    const send = vi
      .fn()
      .mockRejectedValue(new ConditionalCheckFailedException({ message: "failed", $metadata: {} }));
    await expect(
      createDynamoPresence({ send }, "t").clearPresence("demo", GENERATION),
    ).resolves.toBe(false);
  });

  it("surfaces any other failure, which is safe to retry because the condition still applies", async () => {
    const send = vi.fn().mockRejectedValue(new Error("throttled"));
    await expect(
      createDynamoPresence({ send }, "t").clearPresence("demo", GENERATION),
    ).rejects.toThrow("throttled");
  });
});
