import { describe, expect, it } from "vitest";
import type { TunnelItem } from "../src/ports.ts";
import { visitorEvent } from "./support/events.ts";
import { World, readyTunnel } from "./support/world.ts";

interface Seen {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  cookies: readonly string[] | undefined;
  body: string;
  registryReads: number;
  elapsedMs: number;
  connects: number;
}

async function visit(
  tunnel: TunnelItem | undefined,
  visitor = "visitor@example.test",
): Promise<{ seen: Seen; closeReason: unknown }> {
  const world = new World();
  if (tunnel) world.registry.set("demo", tunnel);
  else world.registry.delete("demo");
  const startedAt = world.scheduler.now();
  const { sink, done } = world.request(visitorEvent({ headers: { "x-tunnel-user": visitor } }));
  await world.advanceUntilDone(done);
  const { "x-tunnel-request-id": requestId, ...headers } = sink.head?.headers ?? {};
  expect(requestId).toMatch(/^[0-9a-f]{16}$/);
  return {
    seen: {
      status: sink.head?.status,
      headers,
      cookies: sink.head?.cookies,
      body: sink.text(),
      registryReads: world.registryReads.length,
      elapsedMs: world.scheduler.now() - startedAt,
      connects: world.connects,
    },
    closeReason: world.logs[0]!.closeReason,
  };
}

describe("uniform Not Active page", () => {
  it("is identical for an unclaimed name, a Tunnel the Visitor is not listed on, and an offline Tunnel", async () => {
    const unclaimed = await visit(undefined);
    const notListed = await visit(readyTunnel(), "stranger@example.test");
    const offline = await visit(readyTunnel({ state: "connecting" }));
    const expired = await visit(readyTunnel({ leaseExpiresAt: 1 }));
    const unlistedAndOffline = await visit(
      readyTunnel({ generation: undefined }),
      "stranger@example.test",
    );

    expect(unclaimed.seen.status).toBe(404);
    expect(unclaimed.seen.body).toBe("PAGE:offline");
    for (const other of [notListed, offline, expired, unlistedAndOffline]) {
      expect(other.seen).toEqual(unclaimed.seen);
    }
  });

  it("still records the real reason in the log line, which the Visitor never sees", async () => {
    expect((await visit(undefined)).closeReason).toBe("offline");
    expect((await visit(readyTunnel(), "stranger@example.test")).closeReason).toBe(
      "not_on_visitor_list",
    );
    expect((await visit(readyTunnel({ state: "connecting" }))).closeReason).toBe("offline");
  });

  it("does the same work for each case: one registry read, no MQTT, no delay", async () => {
    const cases = [
      await visit(undefined),
      await visit(readyTunnel(), "stranger@example.test"),
      await visit(readyTunnel({ state: "connecting" })),
    ];
    for (const { seen } of cases) {
      expect(seen.registryReads).toBe(1);
      expect(seen.connects).toBe(0);
      expect(seen.elapsedMs).toBe(0);
    }
  });
});
