import { FrameType, decodeRequestHead } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import type { TunnelItem } from "../src/ports.ts";
import {
  SECRET_HEADER,
  TUNNEL_HOST,
  VISITOR,
  functionUrlEvent,
  visitorEvent,
} from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { GENERATION, OWNER, World, readyTunnel } from "./support/world.ts";

async function respond(world: World, event = visitorEvent()) {
  const { sink, done } = world.request(event);
  await world.advanceUntilDone(done);
  return sink;
}

describe("ingress secret", () => {
  it.each([
    ["no header", {}],
    ["a wrong secret", { [SECRET_HEADER]: "wrong" }],
    ["an empty secret", { [SECRET_HEADER]: "" }],
  ])("rejects %s before any other work", async (_label, headers) => {
    const world = new World();
    const sink = await respond(
      world,
      functionUrlEvent({
        headers: { "x-tunnel-host": TUNNEL_HOST, "x-tunnel-user": VISITOR, ...headers },
      }),
    );
    expect(sink.head?.status).toBe(403);
    expect(world.registryReads).toEqual([]);
    expect(world.connects).toBe(0);
    expect(world.pageReads).toEqual([]);
    expect(world.logs).toEqual([]);
    expect(world.transportEvents).toEqual([]);
  });

  it("accepts the previous secret as well as the current one", async () => {
    const world = new World();
    world.request(
      visitorEvent({ headers: { [SECRET_HEADER]: "previous-secret-0123456789-abcdefghi" } }),
    );
    await world.settle();
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
  });

  it("answers 500 without touching the registry when the secrets cannot be loaded", async () => {
    const world = new World();
    const deps = { ...world.deps(), loadSecrets: () => Promise.reject(new Error("down")) };
    const sink = new RecordingSink();
    await handleVisitorRequest(visitorEvent(), sink, deps);
    expect(sink.head?.status).toBe(500);
    expect(world.registryReads).toEqual([]);
  });
});

describe("registry verdicts", () => {
  const offlineCases: [string, TunnelItem | undefined][] = [
    ["an unclaimed name", undefined],
    ["a Tunnel without presence", readyTunnel({ generation: undefined })],
    ["a connecting Tunnel", readyTunnel({ state: "connecting" })],
    ["an expired lease", readyTunnel({ leaseExpiresAt: 1_800_000_000 - 1 })],
  ];

  it.each(offlineCases)(
    "gives the offline page for %s without touching MQTT",
    async (_label, item) => {
      const world = new World();
      if (item) world.registry.set("demo", item);
      else world.registry.delete("demo");
      const sink = await respond(world);
      expect(sink.head?.status).toBe(404);
      expect(sink.text()).toBe("PAGE:offline");
      expect(world.connects).toBe(0);
    },
  );

  it("gives the offline page for a host that cannot be a name", async () => {
    const world = new World();
    const sink = await respond(
      world,
      visitorEvent({ headers: { "x-tunnel-host": "t.example.test" } }),
    );
    expect(sink.head?.status).toBe(404);
    expect(world.registryReads).toEqual([]);
  });

  it("answers a signed-in stranger with the same 404 Not Active page as an offline Tunnel", async () => {
    const world = new World();
    const sink = await respond(
      world,
      visitorEvent({ headers: { "x-tunnel-user": "stranger@example.test" } }),
    );
    expect(sink.head?.status).toBe(404);
    expect(sink.text()).toBe("PAGE:offline");
    expect(world.connects).toBe(0);
    expect(world.logs[0]).toMatchObject({ closeReason: "not_on_visitor_list" });
  });

  it("answers 403 without reading the registry when the request carries no identity", async () => {
    const world = new World();
    const event = visitorEvent();
    delete event.headers["x-tunnel-user"];
    const sink = await respond(world, event);
    expect(sink.head?.status).toBe(403);
    expect(world.registryReads).toEqual([]);
    expect(world.connects).toBe(0);
  });

  it("lets the Owner through without a visitor-list entry, in any letter case", async () => {
    const world = new World();
    world.registry.set("demo", readyTunnel({ visitors: new Set() }));
    world.request(visitorEvent({ headers: { "x-tunnel-user": OWNER.toUpperCase() } }));
    await world.settle();
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
  });

  it("gives the update page for a protocol version the bridge does not speak", async () => {
    const world = new World();
    world.registry.set("demo", readyTunnel({ protocolVersion: 2 }));
    const sink = await respond(world);
    expect(sink.head?.status).toBe(503);
    expect(sink.text()).toBe("PAGE:update");
    expect(world.connects).toBe(0);
  });

  it("answers 501 to an upgrade request", async () => {
    const world = new World();
    const sink = await respond(world, visitorEvent({ headers: { upgrade: "websocket" } }));
    expect(sink.head?.status).toBe(501);
    expect(world.connects).toBe(0);
  });

  it("reads the Tunnel item once per request, by name", async () => {
    const world = new World();
    await respond(world, visitorEvent({ headers: { "x-tunnel-user": "stranger@example.test" } }));
    expect(world.registryReads).toEqual(["demo"]);
  });
});

describe("request body cap", () => {
  it("answers 413 above 4 MB before touching MQTT", async () => {
    const world = new World();
    const body = Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64");
    const sink = await respond(
      world,
      visitorEvent({ method: "POST", body, isBase64Encoded: true }),
    );
    expect(sink.head?.status).toBe(413);
    expect(world.connects).toBe(0);
    expect(world.transportEvents).toEqual([]);
  });

  it("answers 431 when the head alone does not fit one frame", async () => {
    const world = new World();
    const sink = await respond(world, visitorEvent({ headers: { "x-big": "y".repeat(102_400) } }));
    expect(sink.head?.status).toBe(431);
    expect(world.connects).toBe(0);
  });
});

describe("request publication", () => {
  it("subscribes to the stream topic before publishing REQ_HEAD to the generation's request topic", async () => {
    const world = new World();
    world.request(
      visitorEvent({ rawPath: "/x", rawQueryString: "a=1", headers: { accept: "text/html" } }),
    );
    await world.settle();

    const [subscribe, publish] = world.transportEvents;
    expect(subscribe).toMatch(/^subscribe t\/v1\/demo\/s\/[0-9a-f]{16}$/);
    expect(publish).toBe(`publish t/v1/demo/g/${GENERATION}/req`);

    const [head] = world.cli.framesOfType(FrameType.REQ_HEAD);
    const decoded = decodeRequestHead(head!.payload);
    expect(decoded).toMatchObject({ method: "GET", path: "/x", query: "a=1" });
    expect(decoded.headers).toContainEqual(["accept", "text/html"]);
    expect(decoded.headers).toContainEqual(["host", TUNNEL_HOST]);
    expect(decoded.headers.some(([name]) => name === SECRET_HEADER)).toBe(false);
  });

  it("puts the same request id in the head, the log line and the bridge's own error page", async () => {
    const world = new World();
    const { sink, done } = world.request(visitorEvent());
    await world.settle();
    world.cli.error("busy");
    await world.advanceUntilDone(done);

    const [head] = world.cli.framesOfType(FrameType.REQ_HEAD);
    const sent = decodeRequestHead(head!.payload).headers.find(
      ([n]) => n === "x-tunnel-request-id",
    );
    expect(sink.head?.headers["x-tunnel-request-id"]).toBe(sent![1]);
    expect(world.logs[0]!.requestId).toBe(sent![1]);
  });
});
