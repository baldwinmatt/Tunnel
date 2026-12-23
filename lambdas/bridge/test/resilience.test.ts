import { FrameType, decodeFrame } from "@tunnel/codec";
import { describe, expect, it, vi } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { CLEANUP_TIMEOUT_MS } from "../src/limits.ts";
import type { BridgeTransport } from "../src/ports.ts";
import { createTransportCache } from "../src/transport-cache.ts";
import { visitorEvent } from "./support/events.ts";
import { ManualScheduler } from "./support/scheduler.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const text = (value: string) => new TextEncoder().encode(value);

function fakeTransport(connected = true) {
  const transport = {
    connected,
    publish: vi.fn(),
    subscribe: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
    isConnected: () => transport.connected,
  };
  return transport satisfies BridgeTransport & { connected: boolean };
}

describe("transport cache", () => {
  it("reuses a connected transport", async () => {
    const open = vi.fn(async () => fakeTransport());
    const { connect } = createTransportCache(open, new ManualScheduler());
    const first = await connect();
    expect(await connect()).toBe(first);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("replaces a transport that is no longer connected and closes the old one", async () => {
    const stale = fakeTransport();
    const open = vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(fakeTransport());
    const { connect } = createTransportCache(open, new ManualScheduler());
    await connect();
    stale.connected = false;
    const next = await connect();
    expect(next).not.toBe(stale);
    expect(open).toHaveBeenCalledTimes(2);
    expect(stale.close).toHaveBeenCalled();
  });

  it("closes the cached connection on release and opens a new one afterwards", async () => {
    const open = vi.fn(() => Promise.resolve(fakeTransport()));
    const { connect, release } = createTransportCache(open, new ManualScheduler());
    const first = await connect();
    await release();
    expect(first.close).toHaveBeenCalledOnce();
    expect(await connect()).not.toBe(first);
  });

  it("gives up waiting for a release that never settles", async () => {
    const scheduler = new ManualScheduler();
    const stuck = { ...fakeTransport(), close: vi.fn(() => new Promise<void>(() => undefined)) };
    const { connect, release } = createTransportCache(() => Promise.resolve(stuck), scheduler);
    await connect();
    const released = release();
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    scheduler.advanceTo(scheduler.now() + CLEANUP_TIMEOUT_MS);
    scheduler.runDue();
    await released;
    expect(stuck.close).toHaveBeenCalledOnce();
  });

  it("does not wait for a connection that is still opening, and closes it when it arrives", async () => {
    const scheduler = new ManualScheduler();
    const late = fakeTransport();
    let arrive!: (transport: typeof late) => void;
    const { connect, release } = createTransportCache(
      () => new Promise<typeof late>((resolve) => (arrive = resolve)),
      scheduler,
    );
    void connect();
    const released = release();
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    scheduler.advanceTo(scheduler.now() + CLEANUP_TIMEOUT_MS);
    scheduler.runDue();
    await released;

    arrive(late);
    await Promise.resolve();
    expect(late.close).toHaveBeenCalledOnce();
  });

  it("keeps a connection opened while a release was waiting", async () => {
    const first = fakeTransport();
    const second = fakeTransport();
    const opened = [first, second];
    const { connect, release } = createTransportCache(
      () => Promise.resolve(opened.shift()!),
      new ManualScheduler(),
    );
    await connect();
    const released = release();
    const next = await connect();
    await released;
    expect(next).toBe(second);
    expect(await connect()).toBe(second);
    expect(second.close).not.toHaveBeenCalled();
  });

  it("opens a new connection when asked for a fresh one", async () => {
    const open = vi.fn(async () => fakeTransport());
    const { connect } = createTransportCache(open, new ManualScheduler());
    const first = await connect();
    expect(await connect(true)).not.toBe(first);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed open", async () => {
    const open = vi
      .fn()
      .mockRejectedValueOnce(new Error("no"))
      .mockResolvedValueOnce(fakeTransport());
    const { connect } = createTransportCache(open, new ManualScheduler());
    await expect(connect()).rejects.toThrow("no");
    await expect(connect()).resolves.toBeDefined();
  });
});

describe("retry on a transport that failed before anything was published", () => {
  it("retries once on a fresh connection when subscribing fails", async () => {
    const world = new World();
    world.subscribeFailures = 1;
    const { sink, done } = world.request(visitorEvent());
    await world.settle();
    expect(world.connectCalls).toEqual([false, true]);
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
    expect(sink.head).toBeUndefined();

    world.cli.serve(200, [], [text("ok")]);
    await world.advanceUntilDone(done);
    expect(sink.text()).toBe("ok");
    expect(world.logs).toHaveLength(1);
  });

  it("does not retry when the REQ_HEAD publish fails, since the broker may have delivered it", async () => {
    const world = new World();
    world.publishFailures = 1;
    const { sink, done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);
    const headAttempts = world.publishAttempts.filter(
      (bytes) => decodeFrame(bytes).type === FrameType.REQ_HEAD,
    );
    expect(headAttempts).toHaveLength(1);
    expect(world.connectCalls).toEqual([false]);
    expect(sink.head?.status).toBe(502);
    expect(world.logs[0]!.closeReason).toBe("publish_failed");
  });

  it("answers 502 after a second failure and does not try a third time", async () => {
    const world = new World();
    world.subscribeFailures = 2;
    const { sink, done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);
    expect(world.connectCalls).toEqual([false, true]);
    expect(sink.head?.status).toBe(502);
    expect(world.logs[0]!.closeReason).toBe("connect_failed");
    expect(world.cli.received).toHaveLength(0);
  });

  it("retries a connection that cannot be opened", async () => {
    const world = new World();
    const deps = world.deps();
    const connect = deps.connect;
    deps.connect = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockImplementation(connect) as typeof connect;
    handleVisitorRequest(visitorEvent(), new RecordingSink(), deps).catch(() => undefined);
    await world.settle();
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
  });

  it("does not retry a later publish failure either", async () => {
    const world = new World();
    world.cli.autoAck = false;
    const body = Buffer.alloc(300_000).toString("base64");
    const { sink, done } = world.request(
      visitorEvent({ method: "POST", body, isBase64Encoded: true }),
    );
    await world.settle();
    world.publishFailures = 1;
    world.cli.send(FrameType.ACK, 0, new Uint8Array([0, 0, 0, 0]));
    await world.advanceUntilDone(done);
    expect(world.connectCalls).toEqual([false]);
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);
    expect(sink.head?.status).toBe(502);
  });
});

describe("gap timer", () => {
  it("still fails the stream at the 2 s deadline when timers fire 1 ms early", async () => {
    const world = new World();
    world.scheduler.earlyByMs = 1;
    const { done } = world.request(visitorEvent());
    await world.settle();
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 2, text("c"));
    await world.settle();
    const opened = world.scheduler.now();
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("gap_timeout");
    expect(world.scheduler.now() - opened).toBeLessThan(2_100);
  });
});

describe("request start time", () => {
  it("counts the 50 s RES_HEAD deadline from the request, not from the end of setup", async () => {
    const world = new World();
    world.connectDelayMs = 10_000;
    const { sink, done } = world.request(visitorEvent());
    const startedAt = world.scheduler.now();
    await world.settle();
    for (let elapsed = 0; elapsed < 60_000 && !sink.head; elapsed += 5_000) {
      await world.advance(5_000);
      world.cli.send(FrameType.PING, 0);
    }
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(504);
    expect(world.scheduler.now() - startedAt).toBe(50_000);
    expect(world.logs[0]!.closeReason).toBe("head_timeout");
  });

  it("cancels the work when the Visitor leaves during setup", async () => {
    const world = new World();
    world.connectDelayMs = 10_000;
    const { sink, done } = world.request(visitorEvent());
    await world.advance(5_000);
    sink.viewerLeaves();
    await world.advanceUntilDone(done);
    expect(world.cli.received).toHaveLength(0);
    expect(world.transportEvents).toEqual([]);
    expect(sink.head).toBeUndefined();
    expect(world.logs[0]).toMatchObject({ closeReason: "viewer_closed" });
  });
});
