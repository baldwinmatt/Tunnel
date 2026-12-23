import { FrameType } from "@tunnel/codec";
import { beforeEach, describe, expect, it } from "vitest";
import { visitorEvent } from "./support/events.ts";
import { OWNER, World, readyTunnel } from "./support/world.ts";

const RECHECK_MS = 30_000;
const PING_STEP_MS = 10_000;

/** Set once a stream's head is committed; DATA before that is a protocol error. */
let nextSeq: number | undefined;

beforeEach(() => {
  nextSeq = undefined;
});

/** Opens a stream with headers committed and the CLI quiet but alive. */
async function openStream(world: World, visitor?: string) {
  const headers: Record<string, string> = visitor ? { "x-tunnel-user": visitor } : {};
  const request = world.request(visitorEvent({ headers }));
  await world.settle();
  world.cli.head(200, [["content-type", "text/event-stream"]]);
  await world.settle();
  nextSeq = 1;
  return request;
}

/** Passes `ms` with the CLI pinging and sending an event every step, so only the re-check can end the stream. */
async function pass(world: World, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += PING_STEP_MS) {
    world.cli.send(FrameType.PING, 0);
    if (nextSeq !== undefined) {
      world.cli.send(FrameType.DATA, nextSeq++, new TextEncoder().encode("data: e\n\n"));
    }
    await world.advance(Math.min(PING_STEP_MS, ms - elapsed));
  }
}

function cancels(world: World): number {
  return world.cli.framesOfType(FrameType.CANCEL).length;
}

describe("re-check of an open stream", () => {
  it("leaves a stream alone while nothing changed, reading the registry every 30 s", async () => {
    const world = new World();
    const { sink } = await openStream(world);
    expect(world.registryReads).toHaveLength(1);
    await pass(world, RECHECK_MS);
    expect(world.registryReads).toHaveLength(2);
    await pass(world, RECHECK_MS);
    expect(world.registryReads).toHaveLength(3);
    expect(sink.destroyed).toBe(false);
    expect(cancels(world)).toBe(0);
  });

  it("ends a stream within 30 s of the Visitor's removal: CANCEL, response destroyed", async () => {
    const world = new World();
    const { sink, done } = await openStream(world);
    await pass(world, 10_000);
    world.registry.set("demo", readyTunnel({ visitors: new Set() }));
    await pass(world, 19_999);
    expect(sink.destroyed).toBe(false);
    await pass(world, 1);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(cancels(world)).toBe(1);
    expect(world.logs[0]!.closeReason).toBe("visitor_removed");
  });

  it("ends the stream when the Tunnel item is gone", async () => {
    const world = new World();
    const { sink, done } = await openStream(world);
    world.registry.delete("demo");
    await pass(world, RECHECK_MS);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(cancels(world)).toBe(1);
    expect(world.logs[0]!.closeReason).toBe("released");
  });

  it("ends the stream when the generation was replaced, or cleared", async () => {
    for (const generation of ["gen-2", undefined]) {
      const world = new World();
      const { sink, done } = await openStream(world);
      world.registry.set("demo", readyTunnel({ generation }));
      await pass(world, RECHECK_MS);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(cancels(world)).toBe(1);
      expect(world.logs[0]!.closeReason).toBe("generation_changed");
    }
  });

  it("ends the stream when the kill flag is set, even if everything else is unchanged", async () => {
    const world = new World();
    const { sink, done } = await openStream(world);
    world.killed = true;
    await pass(world, RECHECK_MS);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(cancels(world)).toBe(1);
    expect(world.logs[0]!.closeReason).toBe("killed");
  });

  it("lets the kill flag win over any other reason", async () => {
    const world = new World();
    const { done } = await openStream(world);
    world.killed = true;
    world.registry.delete("demo");
    await pass(world, RECHECK_MS);
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("killed");
  });

  it("never removes the Owner because of the visitor list", async () => {
    const world = new World();
    const { sink } = await openStream(world, OWNER);
    world.registry.set("demo", readyTunnel({ visitors: new Set() }));
    await pass(world, RECHECK_MS * 2);
    expect(sink.destroyed).toBe(false);
    expect(cancels(world)).toBe(0);
  });

  it("matches the Visitor's email case-insensitively, as the first read does", async () => {
    const world = new World();
    const { sink } = await openStream(world, "VISITOR@example.test");
    await pass(world, RECHECK_MS);
    expect(sink.destroyed).toBe(false);
  });

  it("ends a stream whose headers have not committed with the uniform Not Active page", async () => {
    const world = new World();
    const request = world.request(visitorEvent());
    await world.settle();
    world.killed = true;
    await pass(world, RECHECK_MS);
    await world.advanceUntilDone(request.done);
    expect(request.sink.head?.status).toBe(404);
    expect(request.sink.text()).toBe("PAGE:offline");
    expect(request.sink.destroyed).toBe(false);
    expect(cancels(world)).toBe(1);
    expect(world.logs[0]).toMatchObject({ status: 404, closeReason: "killed" });
  });

  describe("read failures", () => {
    it("tolerate one failed read and two in a row, then recover", async () => {
      const world = new World();
      const { sink } = await openStream(world);
      world.registryFailures = 2;
      await pass(world, RECHECK_MS * 2);
      expect(sink.destroyed).toBe(false);
      await pass(world, RECHECK_MS * 2);
      expect(sink.destroyed).toBe(false);
    });

    it("end the stream after three in a row, with CANCEL", async () => {
      const world = new World();
      const { sink, done } = await openStream(world);
      world.registryFailures = 3;
      await pass(world, RECHECK_MS * 3);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(cancels(world)).toBe(1);
      expect(world.logs[0]!.closeReason).toBe("recheck_failed");
    });

    it("count a success between failures as a reset", async () => {
      const world = new World();
      const { sink } = await openStream(world);
      for (let round = 0; round < 3; round++) {
        world.registryFailures = 2;
        await pass(world, RECHECK_MS * 3);
      }
      expect(sink.destroyed).toBe(false);
    });
  });

  it("ends the stream when the Tunnel goes offline: lease expired or no longer ready", async () => {
    for (const [change, reason] of [
      [{ leaseExpiresAt: 1 }, "offline"],
      [{ state: "connecting" }, "offline"],
    ] as const) {
      const world = new World();
      const { sink, done } = await openStream(world);
      world.registry.set("demo", readyTunnel(change));
      await pass(world, RECHECK_MS);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(cancels(world)).toBe(1);
      expect(world.logs[0]!.closeReason).toBe(reason);
    }
  });

  it("makes the first re-check due 30 s after the request started, whatever setup took", async () => {
    const world = new World();
    world.subscribeHangs = 1;
    const { sink, done } = world.request(visitorEvent());
    await world.advance(10_000);
    world.cli.head(200);
    await world.settle();
    world.registry.delete("demo");
    const setupMs = world.scheduler.now() - 1_800_000_000_000;
    await pass(world, RECHECK_MS - setupMs - 1);
    expect(sink.destroyed).toBe(false);
    await pass(world, 1);
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("released");
    expect(world.scheduler.now() - 1_800_000_000_000).toBe(RECHECK_MS);
  });

  describe("a read that never answers", () => {
    it("counts as a failure after 5 s, and the next tick reads afresh and sees a kill flag set meanwhile", async () => {
      const world = new World();
      const { sink, done } = await openStream(world);
      world.registryHangs = 1;
      await pass(world, RECHECK_MS);
      expect(world.registryReads).toHaveLength(2);
      world.killed = true;
      await pass(world, RECHECK_MS);
      expect(world.registryReads).toHaveLength(3);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(world.logs[0]!.closeReason).toBe("killed");
    });

    it("ends the stream after three in a row", async () => {
      const world = new World();
      const { done } = await openStream(world);
      world.registryHangs = 3;
      await pass(world, RECHECK_MS * 3);
      await world.advanceUntilDone(done);
      expect(world.logs[0]!.closeReason).toBe("recheck_failed");
    });

    it("is not counted before the 5 s bound", async () => {
      const world = new World();
      const { done } = await openStream(world);
      world.registryHangs = 3;
      await pass(world, RECHECK_MS * 2 + 4_000);
      expect(world.logs).toHaveLength(0);
      await pass(world, 6_000);
      await world.advanceUntilDone(done);
      expect(world.logs[0]!.closeReason).toBe("recheck_failed");
    });
  });

  it("ignores a read that answers after the stream ended", async () => {
    const world = new World();
    const { done } = await openStream(world);
    world.registryHangs = 1;
    await pass(world, RECHECK_MS);
    world.cli.send(FrameType.END, nextSeq!);
    await world.advanceUntilDone(done);
    world.killed = true;
    world.hungReads.splice(0).forEach((release) => release());
    await world.settle();
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("complete");
    expect(cancels(world)).toBe(0);
    expect(world.scheduler.pendingTimers()).toBe(0);
  });

  it("stops every timer on every way a stream ends", async () => {
    const endings: Array<(world: World) => void> = [
      (world) => world.cli.send(FrameType.END, 1),
      (world) => world.cli.error("busy"),
      (world) => world.cli.send(FrameType.CANCEL, 0),
      (world) => world.lostConnection(),
      (world) => (world.killed = true),
    ];
    for (const end of endings) {
      const world = new World();
      const { done } = await openStream(world);
      end(world);
      await pass(world, RECHECK_MS);
      await world.advanceUntilDone(done);
      expect(world.scheduler.pendingTimers()).toBe(0);
    }
  });

  it("logs the same fields as any other stream", async () => {
    const world = new World();
    const { done } = await openStream(world);
    world.killed = true;
    await pass(world, RECHECK_MS);
    await world.advanceUntilDone(done);
    expect(world.logs).toHaveLength(1);
    expect(Object.keys(world.logs[0]!).sort()).toEqual(
      [
        "event",
        "requestId",
        "tunnel",
        "visitor",
        "status",
        "bytes",
        "framesLost",
        "duplicatesDropped",
        "closeReason",
        "coldStart",
        "secretsMs",
        "registryMs",
        "connectMs",
        "subscribeMs",
        "publishMs",
        "firstFrameMs",
        "durationMs",
      ].sort(),
    );
  });
});

describe("kill flag on a new request", () => {
  it("returns the identical Not Active page without touching MQTT", async () => {
    const normal = new World();
    normal.registry.delete("demo");
    const refused = normal.request(visitorEvent());
    await normal.advanceUntilDone(refused.done);

    const world = new World();
    world.killed = true;
    const { sink, done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);

    const { "x-tunnel-request-id": ignoredA, ...expected } = refused.sink.head!.headers;
    const { "x-tunnel-request-id": ignoredB, ...actual } = sink.head!.headers;
    expect(ignoredA).toBeDefined();
    expect(ignoredB).toBeDefined();
    expect(sink.head!.status).toBe(refused.sink.head!.status);
    expect(actual).toEqual(expected);
    expect(sink.text()).toBe(refused.sink.text());
    expect(world.connects).toBe(0);
    expect(world.registryReads).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "killed" });
  });

  it("refuses even the Owner", async () => {
    const world = new World();
    world.killed = true;
    const { sink, done } = world.request(visitorEvent({ headers: { "x-tunnel-user": OWNER } }));
    await world.advanceUntilDone(done);
    expect(sink.head!.status).toBe(404);
    expect(world.connects).toBe(0);
  });
});
