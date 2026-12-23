import { FrameType, decodeAck } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { IDLE_CEILING_MS, MAX_RESPONSE_BYTES } from "../src/limits.ts";
import { visitorEvent } from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

async function start(world: World, sink = new RecordingSink(), event = visitorEvent()) {
  const run = world.request(event, sink);
  await world.settle();
  return run;
}

describe("first answer", () => {
  it("sends CANCEL and a 504 offline page when no ACK or ERROR comes in 3 s", async () => {
    const world = new World();
    world.cli.autoAck = false;
    const { sink, done } = await start(world);
    await world.advance(2_999);
    expect(sink.head).toBeUndefined();
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(504);
    expect(sink.text()).toBe("PAGE:offline");
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("no_ack");
  });

  it.each([
    ["busy", 503, "PAGE:busy"],
    ["too_large", 413, "PAGE:error"],
    ["bad_head", 400, "PAGE:error"],
    ["timeout", 504, "PAGE:timeout"],
    ["internal", 502, "PAGE:error"],
    ["something_new", 502, "PAGE:error"],
  ])("maps a CLI ERROR %s to %i", async (code, status, page) => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.error(code);
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(status);
    expect(sink.text()).toBe(page);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(0);
  });

  it("keeps Retry-After: 2 on the busy page", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.error("busy");
    await world.advanceUntilDone(done);
    expect(sink.head?.headers["retry-after"]).toBe("2");
  });
});

describe("response delivery", () => {
  it("streams head, data and END to the Visitor and ends cleanly", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.serve(
      201,
      [
        ["content-type", "text/plain"],
        ["x-a", "1"],
      ],
      [text("hello "), text("world")],
    );
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(201);
    expect(sink.head?.headers["content-type"]).toBe("text/plain");
    expect(sink.text()).toBe("hello world");
    expect(sink.ended).toBe(true);
    expect(sink.destroyed).toBe(false);
    expect(world.logs[0]).toMatchObject({
      status: 201,
      bytes: 11,
      closeReason: "complete",
      framesLost: 0,
    });
  });

  it("drops Origin cookies with a Domain or a __Host-tunnel name and passes the rest", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.serve(
      200,
      [
        ["set-cookie", "keep=1; Path=/"],
        ["Set-Cookie", "bad=1; Domain=example.test"],
        ["set-cookie", "__Host-tunnel-session=x; Path=/"],
        ["set-cookie", "also=2"],
        ["connection", "close"],
        ["transfer-encoding", "chunked"],
        ["content-length", "1"],
      ],
      [text("x")],
    );
    await world.advanceUntilDone(done);
    expect(sink.head?.cookies).toEqual(["keep=1; Path=/", "also=2"]);
    expect(sink.head?.headers).toEqual({ "content-length": "1" });
  });

  it("delivers frames that arrive out of order, intact", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.END, 3);
    world.cli.send(FrameType.DATA, 2, text("b"));
    world.cli.send(FrameType.DATA, 1, text("a"));
    await world.advanceUntilDone(done);
    expect(sink.text()).toBe("ab");
    expect(sink.ended).toBe(true);
  });

  it("drops exact duplicates and still delivers once", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 1, text("a"));
    world.cli.send(FrameType.DATA, 1, text("a"));
    world.cli.send(FrameType.DATA, 2, text("b"));
    world.cli.send(FrameType.DATA, 2, text("b"));
    world.cli.send(FrameType.END, 3);
    world.cli.send(FrameType.END, 3);
    await world.advanceUntilDone(done);
    expect(sink.text()).toBe("ab");
    expect(sink.destroyed).toBe(false);
    expect(world.logs[0]!.duplicatesDropped).toBe(3);
  });

  it("aborts after the 2 s gap timeout and never delivers data past the hole", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 1, text("a"));
    world.cli.send(FrameType.DATA, 3, text("c"));
    await world.advance(1_999);
    expect(sink.destroyed).toBe(false);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(sink.text()).toBe("a");
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "gap_timeout", framesLost: 1 });
  });

  it("fails at once on a seq far beyond the receive buffer", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 40, text("z"));
    await world.advanceUntilDone(done, 100);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("lost_frame");
  });

  it("aborts when the CLI reports ERROR or CANCEL after headers", async () => {
    for (const end of ["error", "cancel"] as const) {
      const world = new World();
      const { sink, done } = await start(world);
      world.cli.head(200);
      world.cli.send(FrameType.DATA, 1, text("a"));
      await world.settle();
      if (end === "error") world.cli.error("internal");
      else world.cli.send(FrameType.CANCEL, 0);
      await world.advanceUntilDone(done);
      expect(sink.destroyed).toBe(true);
      expect(sink.ended).toBe(false);
    }
  });

  it("gives an error page, not a committed response, for an unreadable head", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.send(FrameType.RES_HEAD, 0, bytes(0xff, 0x00));
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(502);
    expect(sink.text()).toBe("PAGE:error");
  });

  it("gives an error page when DATA comes before any head", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.send(FrameType.DATA, 0, text("x"));
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(502);
  });

  it("aborts the response when the broker connection is lost", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    await world.settle();
    world.lostConnection();
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("transport_lost");
  });

  it("sends CANCEL when the Visitor's connection closes", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    await world.settle();
    sink.viewerLeaves();
    await world.advanceUntilDone(done);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("viewer_closed");
  });
});

describe("drain-gated ACK", () => {
  it("sends no ACK until four frames have drained, then acks the highest drained seq", async () => {
    const world = new World();
    const { sink } = await start(world, new RecordingSink({ manualDrain: true }));
    const acksFromBridge = () =>
      world.cli.framesOfType(FrameType.ACK).map((frame) => decodeAck(frame.payload));

    world.cli.serve(200, [], ["1", "2", "3", "4", "5", "6", "7", "8"].map(text));
    await world.settle();
    expect(sink.pendingWrites()).toBe(1);
    expect(acksFromBridge()).toEqual([]);

    for (let drained = 0; drained < 2; drained++) {
      sink.drainOne();
      await world.settle();
    }
    expect(acksFromBridge()).toEqual([]);

    sink.drainOne();
    await world.settle();
    expect(acksFromBridge()).toEqual([3]);

    for (let drained = 0; drained < 4; drained++) {
      sink.drainOne();
      await world.settle();
    }
    expect(acksFromBridge()).toEqual([3, 7]);
  });

  it("aborts a write that stays blocked for 30 s and sends CANCEL", async () => {
    const world = new World();
    const { sink, done } = await start(world, new RecordingSink({ manualDrain: true }));
    world.cli.serve(200, [], [text("1"), text("2")]);
    await world.settle();
    await world.advance(29_000);
    expect(sink.destroyed).toBe(false);
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("slow_viewer");
  });
});

describe("deadlines and liveness", () => {
  it("returns the 504 timeout page 50 s after the request when no RES_HEAD arrived", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    for (let elapsed = 0; elapsed < 40_000; elapsed += 10_000) {
      world.cli.send(FrameType.PING, 0);
      await world.advance(10_000);
    }
    expect(sink.head).toBeUndefined();
    world.cli.send(FrameType.PING, 0);
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(504);
    expect(sink.text()).toBe("PAGE:timeout");
    expect(world.scheduler.now() - 1_800_000_000_000).toBe(50_000);
    expect(world.logs[0]!.closeReason).toBe("head_timeout");
  });

  it("aborts after 45 s of silence from the CLI", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    await world.settle();
    const silentSince = world.scheduler.now();
    await world.advanceUntilDone(done);
    expect(world.scheduler.now() - silentSince).toBe(45_000);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("silence");
  });

  it("stays open while the CLI's PINGs keep arriving, then completes", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    for (let ping = 1; ping <= 10; ping++) {
      await world.advance(15_000);
      world.cli.send(FrameType.PING, 0);
      if (ping % 4 === 0) world.cli.send(FrameType.DATA, ping / 4, text("."));
    }
    expect(sink.destroyed).toBe(false);
    world.cli.send(FrameType.END, 3);
    await world.advanceUntilDone(done);
    expect(sink.ended).toBe(true);
  });

  it("pings the CLI every 15 s on an open stream", async () => {
    const world = new World();
    await start(world);
    world.cli.head(200);
    await world.advance(44_000);
    const pings = world.cli.framesOfType(FrameType.PING);
    expect(pings).toHaveLength(2);
    expect(pings.every((frame) => frame.seq === 0 && frame.payload.length === 0)).toBe(true);
  });

  it("ends a streaming response cleanly at 880 s and sends CANCEL", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    const begun = world.scheduler.now();
    let seq = 1;
    while (world.scheduler.now() - begun + 15_000 < 880_000) {
      await world.advance(15_000);
      world.cli.send(FrameType.PING, 0);
      world.cli.send(FrameType.DATA, seq++, text("."));
    }
    expect(sink.ended).toBe(false);
    await world.advanceUntilDone(done);
    expect(sink.ended).toBe(true);
    expect(sink.destroyed).toBe(false);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("max_duration");
  });
});

describe("the idle ceiling", () => {
  it("aborts a started response that gets no DATA for 120 s although PINGs keep arriving", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 1, text("a"));
    await world.settle();
    const lastData = world.scheduler.now();
    while (!sink.destroyed && world.scheduler.now() - lastData < 2 * IDLE_CEILING_MS) {
      await world.advance(15_000);
      world.cli.send(FrameType.PING, 0);
    }
    await world.advanceUntilDone(done);

    expect(world.scheduler.now() - lastData).toBe(IDLE_CEILING_MS);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("idle_ceiling");
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
  });

  it("is measured from the head when no DATA follows it", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    await world.settle();
    const headAt = world.scheduler.now();
    while (!sink.destroyed) {
      await world.advance(15_000);
      world.cli.send(FrameType.PING, 0);
    }
    await world.advanceUntilDone(done);

    expect(world.scheduler.now() - headAt).toBe(IDLE_CEILING_MS);
  });

  it("starts over with every DATA frame", async () => {
    const world = new World();
    const { sink } = await start(world);
    world.cli.head(200);
    for (let seq = 1; seq <= 4; seq++) {
      for (let ping = 0; ping < 7; ping++) {
        await world.advance(15_000);
        world.cli.send(FrameType.PING, 0);
      }
      world.cli.send(FrameType.DATA, seq, text("a"));
    }
    await world.settle();

    expect(sink.destroyed).toBe(false);
    expect(sink.ended).toBe(false);
  });
});

describe("response size", () => {
  it("caps a response at 10 MiB", () => {
    expect(MAX_RESPONSE_BYTES).toBe(10 * 1024 * 1024);
  });

  it("answers an error page, not headers, for a declared length over the response cap", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200, [["content-length", String(MAX_RESPONSE_BYTES + 1)]]);
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(502);
    expect(sink.text()).toBe("PAGE:error");
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
  });

  it("aborts a streamed response that passes the response cap", async () => {
    const world = new World({
      broker: { limits: { maxPublishesPerSec: Infinity, maxBytesPerSec: Infinity } },
    });
    const { sink, done } = await start(world);
    const chunk = new Uint8Array(102_400);
    world.cli.head(200);
    let seq = 1;
    while (!sink.destroyed && seq < 2_000) {
      for (let batch = 0; batch < 8; batch++) world.cli.send(FrameType.DATA, seq++, chunk);
      await world.settle();
    }
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(sink.body().length).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(world.logs[0]!.closeReason).toBe("size_limit");
  });
});
