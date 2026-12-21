import { FrameType, decodeAck } from "@tunnel/codec";
import { describe, expect, it, vi } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { visitorEvent } from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const text = (value: string) => new TextEncoder().encode(value);

async function start(world: World, sink = new RecordingSink()) {
  const run = world.request(visitorEvent(), sink);
  await world.settle();
  return run;
}

describe("silence timer and a slow viewer", () => {
  it("does not count the CLI's silence against it while the bridge withholds ACKs for a draining viewer", async () => {
    const world = new World();
    const { sink, done } = await start(world, new RecordingSink({ manualDrain: true }));
    world.cli.serve(200, [], ["1", "2", "3", "4"].map(text));
    await world.settle();

    for (let write = 0; write < 3; write++) {
      await world.advance(20_000);
      expect(sink.destroyed).toBe(false);
      sink.drainOne();
      await world.settle();
    }
    const acks = world.cli.framesOfType(FrameType.ACK).map((frame) => decodeAck(frame.payload));
    expect(acks).toEqual([3]);
    expect(sink.destroyed).toBe(false);

    for (let rest = 0; rest < 2; rest++) {
      sink.drainOne();
      await world.advance(1_000);
    }
    await world.advanceUntilDone(done);
    expect(world.logs[0]!.closeReason).toBe("complete");
  });

  it("still fails a stream whose CLI goes quiet after the viewer has drained", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.head(200);
    world.cli.send(FrameType.DATA, 1, text("a"));
    await world.settle();
    await world.advanceUntilDone(done);
    expect(sink.destroyed).toBe(true);
    expect(world.logs[0]!.closeReason).toBe("silence");
  });
});

describe("response heads", () => {
  it.each([100, 101, 199])(
    "treats status %i as an unusable head and answers 502",
    async (status) => {
      const world = new World();
      const { sink, done } = await start(world);
      world.cli.head(status);
      await world.advanceUntilDone(done);
      expect(sink.head?.status).toBe(502);
      expect(sink.text()).toBe("PAGE:error");
      expect(world.logs[0]!.closeReason).toBe("bad_head");
    },
  );

  it("forwards header and cookie names that collide with Object.prototype keys safely", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.serve(
      200,
      [
        ["constructor", "a"],
        ["toString", "b"],
        ["toString", "c"],
        ["__proto__", "d"],
        ["hasOwnProperty", "e"],
      ],
      [text("x")],
    );
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(200);
    const headers = sink.head!.headers;
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    expect(Object.entries(headers).sort()).toEqual([
      ["__proto__", "d"],
      ["constructor", "a"],
      ["hasownproperty", "e"],
      ["tostring", "b, c"],
    ]);
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "maps a CLI ERROR code %s to the generic 502",
    async (code) => {
      const world = new World();
      const { sink, done } = await start(world);
      world.cli.error(code);
      await world.advanceUntilDone(done);
      expect(sink.head?.status).toBe(502);
      expect(sink.text()).toBe("PAGE:error");
    },
  );

  it("drops headers whose name is not an HTTP token or whose value has CR, LF or NUL", async () => {
    const world = new World();
    const { sink, done } = await start(world);
    world.cli.serve(
      200,
      [
        ["x-good", "fine"],
        ["bad name", "v"],
        ["bad:name", "v"],
        ["", "v"],
        ["x-crlf", "a\r\nSet-Cookie: evil=1"],
        ["x-lf", "a\nb"],
        ["x-nul", "a\0b"],
        ["set-cookie", "ok=1"],
        ["set-cookie", "bad=1\r\nx: y"],
        ["x-tab", "a\tb"],
      ],
      [text("x")],
    );
    await world.advanceUntilDone(done);
    expect(sink.head?.headers).toEqual({ "x-good": "fine", "x-tab": "a\tb" });
    expect(sink.head?.cookies).toEqual(["ok=1"]);
  });
});

describe("undrained frame bound", () => {
  it("cancels a CLI that keeps sending past the window while the viewer is stalled", async () => {
    const world = new World();
    const { sink, done } = await start(world, new RecordingSink({ manualDrain: true }));
    world.cli.head(200);
    for (let seq = 1; seq <= 30; seq++) world.cli.send(FrameType.DATA, seq, text("x"));
    await world.advanceUntilDone(done, 10_000);
    expect(sink.destroyed).toBe(true);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("inbox_overflow");
  });

  it("allows a full receive buffer plus the window", async () => {
    const world = new World();
    const { sink } = await start(world, new RecordingSink({ manualDrain: true }));
    world.cli.head(200);
    for (let seq = 1; seq <= 15; seq++) world.cli.send(FrameType.DATA, seq, text("x"));
    await world.settle();
    expect(sink.destroyed).toBe(false);
  });
});

describe("failure while answering", () => {
  it("still writes the log line and returns when the page store fails too", async () => {
    const world = new World();
    const deps = world.deps();
    deps.registry = { getTunnel: () => Promise.reject(new Error("db")) };
    deps.pages = { get: () => Promise.reject(new Error("s3")) };
    const sink = new RecordingSink();
    await handleVisitorRequest(visitorEvent(), sink, deps);
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "internal_error" });
    expect(sink.destroyed).toBe(true);
  });

  it("never starts the response twice when writing a page fails midway", async () => {
    const world = new World();
    world.registry.delete("demo");
    const sink = new RecordingSink();
    const start = vi.spyOn(sink, "start");
    vi.spyOn(sink, "write").mockRejectedValue(new Error("closed"));
    await handleVisitorRequest(visitorEvent(), sink, world.deps());
    expect(start).toHaveBeenCalledTimes(1);
    expect(world.logs).toHaveLength(1);
    expect(sink.destroyed).toBe(true);
  });
});
