import { FrameType } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import type { BridgeTransport } from "../src/ports.ts";
import { createTransportCache } from "../src/transport-cache.ts";
import { visitorEvent } from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const text = (value: string) => new TextEncoder().encode(value);
const never = () => new Promise<never>(() => undefined);

async function wrap(world: World, overrides: Partial<BridgeTransport>): Promise<BridgeTransport> {
  const real = await world.deps().connect();
  return {
    publish: (topic, payload) => real.publish(topic, payload),
    subscribe: (topic, listener) => real.subscribe(topic, listener),
    close: () => real.close(),
    isConnected: () => real.isConnected(),
    ...overrides,
  };
}

describe("a half-dead connection cannot hold up the Visitor", () => {
  it("retries within the close budget when closing the stale connection never settles", async () => {
    const world = new World();
    world.subscribeHangs = 0;
    const stale = await wrap(world, { subscribe: never, close: never });
    const healthy = await wrap(world, {});
    const opened = [stale, healthy];
    const deps = world.deps();
    deps.connect = createTransportCache(
      () => Promise.resolve(opened.shift()!),
      world.scheduler,
    ).connect;

    const sink = new RecordingSink();
    const done = handleVisitorRequest(visitorEvent(), sink, deps);
    await world.advance(12_000);
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
    world.cli.serve(200, [], [text("ok")]);
    await world.advanceUntilDone(done);
    expect(sink.text()).toBe("ok");
  });

  it("finishes the invocation when unsubscribing never settles", async () => {
    const world = new World();
    const deps = world.deps();
    const real = await world.deps().connect();
    const transport = await wrap(world, {
      subscribe: async (topic, listener) => {
        await real.subscribe(topic, listener);
        return never;
      },
    });
    deps.connect = () => Promise.resolve(transport);
    const done = handleVisitorRequest(visitorEvent(), new RecordingSink(), deps);
    await world.settle();
    world.cli.serve(200, [], [text("ok")]);
    const before = world.scheduler.now();
    await world.advanceUntilDone(done);
    expect(world.scheduler.now() - before).toBeLessThanOrEqual(2_000);
    expect(world.logs[0]!.closeReason).toBe("complete");
  });

  it("starts no timer when subscribe throws synchronously", async () => {
    const world = new World();
    const deps = world.deps();
    const thrower = await wrap(world, {
      subscribe: () => {
        throw new Error("sync");
      },
    });
    deps.connect = () => Promise.resolve(thrower);
    const sink = new RecordingSink();
    await handleVisitorRequest(visitorEvent(), sink, deps);
    expect(sink.head?.status).toBe(502);
    expect(world.scheduler.pendingTimers()).toBe(0);
  });
});
