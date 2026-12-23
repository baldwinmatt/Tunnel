import { FrameType } from "@tunnel/codec";
import { describe, expect, it, vi } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { visitorEvent } from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const text = (value: string) => new TextEncoder().encode(value);
const KEEPALIVE = ": keepalive\n\n";
const SSE_HEAD: [string, string][] = [["content-type", "text/event-stream"]];

async function startStream(
  world: World,
  contentType: string | undefined,
  sink = new RecordingSink(),
) {
  const run = world.request(visitorEvent(), sink);
  await world.settle();
  world.cli.head(200, contentType === undefined ? [] : [["Content-Type", contentType]]);
  await world.settle();
  return run;
}

const startSse = (world: World, sink?: RecordingSink) =>
  startStream(world, "text/event-stream", sink);

function keepalives(sink: RecordingSink): number {
  return sink.text().split(KEEPALIVE).length - 1;
}

/** Lets `ms` pass in 10 s steps, the CLI pinging each step so its silence timer stays fresh. */
async function quietFor(world: World, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 10_000) {
    world.cli.send(FrameType.PING, 0);
    await world.advance(Math.min(10_000, ms - elapsed));
  }
}

describe("SSE keepalive timing", () => {
  it("writes a keepalive at exactly 15 s of body silence and not before, then every 15 s", async () => {
    const world = new World();
    const { sink } = await startSse(world);
    await world.advance(14_999);
    expect(keepalives(sink)).toBe(0);
    await world.advance(1);
    expect(keepalives(sink)).toBe(1);
    await world.advance(14_999);
    expect(keepalives(sink)).toBe(1);
    await world.advance(1);
    expect(keepalives(sink)).toBe(2);
    expect(sink.chunks.map((chunk) => Buffer.from(chunk).toString())).toEqual([
      KEEPALIVE,
      KEEPALIVE,
    ]);
  });

  it("restarts the 15 s wait whenever body bytes are written", async () => {
    const world = new World();
    const { sink } = await startSse(world);
    await world.advance(10_000);
    world.cli.send(FrameType.DATA, 1, text("data: a\n\n"));
    await world.advance(14_999);
    expect(keepalives(sink)).toBe(0);
    await world.advance(1);
    expect(keepalives(sink)).toBe(1);
  });

  it.each([
    ["application/json"],
    ["text/event-stream-x"],
    ["text/plain; format=text/event-stream"],
    [undefined],
  ])("never writes one for content type %s", async (contentType) => {
    const world = new World();
    const { sink } = await startStream(world, contentType);
    await quietFor(world, 40_000);
    expect(sink.chunks).toEqual([]);
  });

  it.each([
    ["Text/Event-Stream"],
    ["text/event-stream; charset=utf-8"],
    ["TEXT/EVENT-STREAM ;x=y"],
  ])("treats %s as an event stream", async (contentType) => {
    const world = new World();
    const { sink } = await startStream(world, contentType);
    await world.advance(15_000);
    expect(keepalives(sink)).toBe(1);
  });
});

describe("SSE keepalive eligibility", () => {
  async function chunksAfterQuiet(headers: [string, string][]): Promise<number> {
    const world = new World();
    const run = world.request(visitorEvent());
    await world.settle();
    world.cli.head(200, [["content-type", "text/event-stream"], ...headers]);
    await world.settle();
    await quietFor(world, 40_000);
    return run.sink.chunks.length;
  }

  it.each([
    [[["content-encoding", "gzip"]]],
    [[["content-encoding", "br"]]],
    [[["content-length", "100"]]],
    [[["Content-Encoding", "identity, gzip"]]],
  ] as [[string, string][]][])("writes no keepalive when headers are %j", async (headers) => {
    expect(await chunksAfterQuiet(headers)).toBe(0);
  });

  it.each([[[["content-encoding", "identity"]]], [[["Content-Encoding", " Identity "]]], [[]]] as [
    [string, string][],
  ][])("still writes keepalives when headers are %j", async (headers) => {
    expect(await chunksAfterQuiet(headers)).toBeGreaterThan(0);
  });
});

describe("SSE keepalive never splits an event", () => {
  async function silenceAfter(chunks: string[]): Promise<number> {
    const world = new World();
    const { sink } = await startSse(world);
    chunks.forEach((chunk, index) => world.cli.send(FrameType.DATA, index + 1, text(chunk)));
    await world.settle();
    const before = sink.chunks.length;
    await world.advance(15_000);
    return sink.chunks.length - before;
  }

  it.each([
    [["data: x\n\n"]],
    [["data: x\r\n\r\n"]],
    [["data: x\r\r"]],
    [["data: x\r\n\n"]],
    [["data: x\n\r\n"]],
    [["data: x\n\r"]],
    [["data: x\r\n\r"]],
    [["data: x\n", "\n"]],
    [["data: x\r", "\n\r"]],
    [["data: x\r\n", "\r\n"]],
    [["data: x\n\ndata: y\n\n", "\n"]],
  ])("writes after blank-line boundary %j", async (chunks) => {
    expect(await silenceAfter(chunks)).toBe(1);
  });

  it.each([
    [["data: x"]],
    [["data: x\n"]],
    [["data: x\r\n"]],
    [["data: x\r"]],
    [["data: x\r", "\n"]],
    [["data: x\n\ndata: y"]],
    [["data: x\n\ndata: y\n"]],
    [["data: x\n\n", "d"]],
    [["\n\ndata: x\r\n"]],
  ])("waits mid-event after %j", async (chunks) => {
    expect(await silenceAfter(chunks)).toBe(0);
  });

  it("holds the keepalive while mid-event, then writes it 15 s after the bytes that closed the event", async () => {
    const world = new World();
    const { sink } = await startSse(world);
    world.cli.send(FrameType.DATA, 1, text("data: x"));
    await quietFor(world, 30_000);
    expect(keepalives(sink)).toBe(0);
    world.cli.send(FrameType.DATA, 2, text("\n\n"));
    await world.advance(14_999);
    expect(keepalives(sink)).toBe(0);
    await world.advance(1);
    expect(sink.text()).toBe(`data: x\n\n${KEEPALIVE}`);
  });

  it("does not count its own bytes as an event in progress", async () => {
    const world = new World();
    const { sink } = await startSse(world);
    await quietFor(world, 45_000);
    expect(keepalives(sink)).toBe(3);
  });
});

describe("SSE disconnect probe", () => {
  it("sends CANCEL and ends the stream when a keepalive write fails", async () => {
    const world = new World();
    const { sink, done } = await startSse(world);
    sink.failWrites = true;
    await world.advance(15_000);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("viewer_closed");
  });

  it("sends CANCEL when the Visitor's connection closes, and writes nothing afterwards", async () => {
    const world = new World();
    const { sink, done } = await startSse(world);
    await world.advance(15_000);
    sink.viewerLeaves();
    await world.advanceUntilDone(done);
    await world.advance(60_000);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(keepalives(sink)).toBe(1);
    expect(world.logs[0]!.closeReason).toBe("viewer_closed");
  });

  it("does not notice a departed Visitor on a non-SSE stream until the next body write", async () => {
    const world = new World();
    const { sink, done } = await startStream(world, "application/json");
    sink.failWrites = true;
    await quietFor(world, 40_000);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(0);
    world.cli.send(FrameType.DATA, 1, text("{}"));
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("viewer_closed");
  });

  it("lets a stream whose headers never came run out its 50 s deadline", async () => {
    const world = new World();
    const { done } = world.request(visitorEvent());
    await world.settle();
    for (let step = 0; step < 4; step++) {
      world.cli.send(FrameType.PING, 0);
      await world.advance(10_000);
    }
    expect(world.logs).toHaveLength(0);
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("head_timeout");
  });
});

describe("SSE lease and liveness", () => {
  it("stays alive through a long quiet period while the bridge pings and keepalives drain", async () => {
    const world = new World();
    const { sink } = await startSse(world, new RecordingSink({ manualDrain: true }));
    let eventSeq = 1;
    const begun = world.scheduler.now();
    for (let tick = 0; tick < 20; tick++) {
      world.cli.send(FrameType.PING, 0);
      if (tick % 6 === 0) world.cli.send(FrameType.DATA, eventSeq++, text("data: e\n\n"));
      await world.advance(15_000);
      sink.drainOne();
      await world.settle();
    }
    expect(world.scheduler.now() - begun).toBe(300_000);
    expect(sink.destroyed).toBe(false);
    expect(keepalives(sink)).toBeGreaterThanOrEqual(15);
    expect(world.cli.framesOfType(FrameType.PING)).toHaveLength(20);
    expect(world.logs).toHaveLength(0);
  });

  it("ends cleanly at 880 s with CANCEL and no keepalive afterwards", async () => {
    const world = new World();
    const { sink, done } = await startSse(world);
    let eventSeq = 1;
    const begun = world.scheduler.now();
    while (world.scheduler.now() - begun + 10_000 < 880_000) {
      // 120 s without DATA ends a response, so an event arrives every 100 s.
      if ((world.scheduler.now() - begun) % 100_000 === 0) {
        world.cli.send(FrameType.DATA, eventSeq++, text("data: e\n\n"));
      }
      await quietFor(world, 10_000);
    }
    expect(sink.ended).toBe(false);
    await world.advanceUntilDone(done);
    expect(sink.ended).toBe(true);
    expect(sink.destroyed).toBe(false);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("max_duration");
    const written = sink.chunks.length;
    await world.advance(60_000);
    expect(sink.chunks).toHaveLength(written);
  });

  it("keeps the 50 s head deadline for an event stream", async () => {
    const world = new World();
    const { sink, done } = world.request(visitorEvent());
    await world.settle();
    await quietFor(world, 40_000);
    world.cli.send(FrameType.PING, 0);
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(504);
  });
});

describe("slow viewers", () => {
  it("aborts when a keepalive write stays blocked for 30 s", async () => {
    const world = new World();
    const { sink, done } = await startSse(world, new RecordingSink({ manualDrain: true }));
    await world.advance(10_000);
    world.cli.send(FrameType.PING, 0);
    await world.advance(5_000);
    expect(sink.pendingWrites()).toBe(1);
    await world.advance(29_999);
    expect(sink.destroyed).toBe(false);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("slow_viewer");
  });

  it("does not treat a quiet event stream as slow while keepalives drain", async () => {
    const world = new World();
    const { sink } = await startSse(world, new RecordingSink({ manualDrain: true }));
    for (let tick = 0; tick < 6; tick++) {
      world.cli.send(FrameType.PING, 0);
      await world.advance(15_000);
      sink.drainOne();
      await world.settle();
    }
    expect(sink.destroyed).toBe(false);
  });

  it.each([["text/event-stream"], ["application/json"]])(
    "aborts a blocked data write at 30 s on %s",
    async (contentType) => {
      const world = new World();
      const { sink, done } = await startStream(
        world,
        contentType,
        new RecordingSink({ manualDrain: true }),
      );
      world.cli.send(FrameType.DATA, 1, text("data: x\n\n"));
      await world.advance(29_999);
      expect(sink.destroyed).toBe(false);
      world.cli.send(FrameType.PING, 0);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
      expect(world.logs[0]!.closeReason).toBe("slow_viewer");
    },
  );

  it("writes no keepalive while a data write is blocked", async () => {
    const world = new World();
    const { sink } = await startSse(world, new RecordingSink({ manualDrain: true }));
    world.cli.send(FrameType.DATA, 1, text("data: x\n\n"));
    await world.advance(20_000);
    expect(sink.pendingWrites()).toBe(1);
    sink.drainOne();
    await world.settle();
    expect(sink.text()).toBe("data: x\n\n");
  });

  it("keeps body order when data arrives while a keepalive is still draining", async () => {
    const world = new World();
    const { sink } = await startSse(world, new RecordingSink({ manualDrain: true }));
    await world.advance(15_000);
    expect(sink.pendingWrites()).toBe(1);
    world.cli.send(FrameType.DATA, 1, text("data: x\n\n"));
    await world.settle();
    expect(sink.pendingWrites()).toBe(1);
    sink.drainOne();
    await world.settle();
    sink.drainOne();
    await world.settle();
    expect(sink.text()).toBe(`${KEEPALIVE}data: x\n\n`);
  });

  it("does not restart the silence timer for frames that arrive during an in-flight data write", async () => {
    const world = new World();
    const { sink } = await startSse(world, new RecordingSink({ manualDrain: true }));
    world.cli.send(FrameType.DATA, 1, text("data: x\n\n"));
    await world.settle();
    const timersWhileWriting = world.scheduler.pendingTimers();
    world.cli.send(FrameType.PING, 0);
    await world.settle();
    expect(world.scheduler.pendingTimers()).toBe(timersWhileWriting);
    sink.drainOne();
    await world.settle();
    expect(world.scheduler.pendingTimers()).toBe(timersWhileWriting + 1);
  });
});

describe("timers and bounds", () => {
  it("leaves no timer behind after a clean end", async () => {
    const world = new World();
    const { done } = await startSse(world);
    world.cli.send(FrameType.END, 1);
    await world.advanceUntilDone(done);
    expect(world.scheduler.pendingTimers()).toBe(0);
  });

  it.each(["viewer", "cli_error", "gap"])(
    "leaves no timer behind after %s ends the stream",
    async (how) => {
      const world = new World();
      const { sink, done } = await startSse(world);
      if (how === "viewer") sink.viewerLeaves();
      if (how === "cli_error") world.cli.error("internal");
      if (how === "gap") world.cli.send(FrameType.DATA, 5, text("late"));
      await world.advanceUntilDone(done);
      expect(world.scheduler.pendingTimers()).toBe(0);
      await world.advance(60_000);
      expect(keepalives(sink)).toBe(0);
    },
  );

  it("cancels a CLI that floods an event stream whose viewer has stalled", async () => {
    const world = new World();
    const { sink, done } = await startSse(world, new RecordingSink({ manualDrain: true }));
    for (let seq = 1; seq <= 30; seq++) world.cli.send(FrameType.DATA, seq, text("data: x\n\n"));
    await world.advanceUntilDone(done, 10_000);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("inbox_overflow");
  });

  it("logs no body bytes, query or cookie for an event stream", async () => {
    const world = new World();
    const event = visitorEvent({
      rawQueryString: "token=QUERY-SECRET",
      cookies: ["sid=COOKIE-SECRET"],
    });
    const { done } = world.request(event);
    await world.settle();
    world.cli.head(200, SSE_HEAD);
    world.cli.send(FrameType.DATA, 1, text("data: BODY-SECRET\n\n"));
    await world.advance(15_000);
    world.cli.send(FrameType.END, 2);
    await world.advanceUntilDone(done);
    const logged = JSON.stringify(world.logs);
    for (const secret of ["QUERY-SECRET", "COOKIE-SECRET", "BODY-SECRET", "keepalive"])
      expect(logged).not.toContain(secret);
  });
});

describe("subscribe timeout", () => {
  it("retries exactly once on a fresh connection when a subscribe hangs for 10 s", async () => {
    const world = new World();
    world.subscribeHangs = 1;
    const { sink, done } = world.request(visitorEvent());
    await world.advance(9_999);
    expect(world.connectCalls).toEqual([false]);
    await world.advance(1);
    expect(world.connectCalls).toEqual([false, true]);
    expect(world.cli.framesOfType(FrameType.REQ_HEAD)).toHaveLength(1);

    world.cli.serve(200, [], [text("ok")]);
    await world.advanceUntilDone(done);
    expect(sink.text()).toBe("ok");
    expect(world.logs[0]!.closeReason).toBe("complete");
  });

  it("drops a subscription that answers after the timeout", async () => {
    const world = new World();
    world.subscribeHangs = 1;
    const { done } = world.request(visitorEvent());
    await world.advance(10_000);
    world.releaseHungSubscribes();
    await world.settle();
    expect(world.bridgeListeners).toHaveLength(1);
    world.cli.serve(200, [], [text("ok")]);
    await world.advanceUntilDone(done);
  });

  it("answers 502 with connect_failed when both attempts hang, publishing nothing", async () => {
    const world = new World();
    world.subscribeHangs = 2;
    const { sink, done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);
    expect(world.connectCalls).toEqual([false, true]);
    expect(sink.head?.status).toBe(502);
    expect(world.logs[0]!.closeReason).toBe("connect_failed");
    expect(world.publishAttempts).toHaveLength(0);
  });

  it("logs connect_failed when both subscribes fail outright", async () => {
    const world = new World();
    world.subscribeFailures = 2;
    const { done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("connect_failed");
  });

  it("logs connect_failed when no connection can be opened", async () => {
    const world = new World();
    const deps = world.deps();
    deps.connect = vi.fn().mockRejectedValue(new Error("down")) as typeof deps.connect;
    await handleVisitorRequest(visitorEvent(), new RecordingSink(), deps);
    expect(world.logs[0]!.closeReason).toBe("connect_failed");
  });

  it("does not retry after a publish, even when the stream later stalls", async () => {
    const world = new World();
    world.publishFailures = 1;
    const { done } = world.request(visitorEvent());
    await world.advanceUntilDone(done);
    expect(world.connectCalls).toEqual([false]);
    expect(world.logs[0]!.closeReason).toBe("publish_failed");
  });
});
