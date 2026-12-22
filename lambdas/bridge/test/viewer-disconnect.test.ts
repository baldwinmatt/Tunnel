import { FrameType } from "@tunnel/codec";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { ABORT_FLUSH_TIMEOUT_MS, createLambdaSink } from "../src/lambda-sink.ts";
import { visitorEvent } from "./support/events.ts";
import { World } from "./support/world.ts";

const text = (value: string) => new TextEncoder().encode(value);

/** The runtime's response stream: a Visitor that drops makes it emit `error`, as the HTTP request to the Runtime API does. */
class ViewerConnection extends Writable {
  readonly received: Buffer[] = [];
  failWrites = false;

  constructor() {
    super({
      write: (chunk: Buffer, _encoding, callback) => {
        if (this.failWrites) return callback(new Error("socket hang up"));
        this.received.push(chunk);
        callback();
      },
    });
  }
}

/**
 * The runtime's response stream as the Runtime Interface Client builds it: an error on it rejects a
 * response promise that nothing awaits until the handler returns, which is an unhandled rejection.
 */
class RuntimeResponseStream extends ViewerConnection {
  readonly responseDone: Promise<void>;

  constructor() {
    super();
    this.responseDone = new Promise((_resolve, reject) => this.on("error", reject));
  }
}

const nextMacrotask = () => new Promise((resolve) => setImmediate(resolve));

const escaped: unknown[] = [];
const recordEscaped = (error: unknown) => escaped.push(error);

beforeEach(() => {
  escaped.length = 0;
  Object.assign(globalThis, {
    awslambda: { HttpResponseStream: { from: (stream: Writable) => stream } },
  });
  process.on("unhandledRejection", recordEscaped);
  process.on("uncaughtException", recordEscaped);
});

afterEach(() => {
  process.off("unhandledRejection", recordEscaped);
  process.off("uncaughtException", recordEscaped);
  Reflect.deleteProperty(globalThis, "awslambda");
});

async function startStream(world: World, headers: [string, string][]) {
  const connection = new ViewerConnection();
  const sink = createLambdaSink(connection);
  const done = handleVisitorRequest(visitorEvent(), sink, world.deps());
  await world.settle();
  world.cli.head(200, headers);
  await world.settle();
  return { connection, sink, done };
}

describe("a Visitor that disconnects mid-stream", () => {
  it("ends the invocation normally, cancels the CLI once and logs viewer_closed when the response stream errors mid-body", async () => {
    const world = new World();
    const { connection, done } = await startStream(world, [["content-type", "text/plain"]]);
    world.cli.send(FrameType.DATA, 1, text("first"));
    await world.settle();

    connection.destroy(new Error("socket hang up"));
    await world.settle();
    await world.advanceUntilDone(done);

    expect(escaped).toEqual([]);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "viewer_closed", bytes: 5 });
  });

  it("does the same when a keepalive write fails", async () => {
    const world = new World();
    const { connection, done } = await startStream(world, [["content-type", "text/event-stream"]]);

    connection.failWrites = true;
    await world.advance(15_000);
    await world.advanceUntilDone(done);

    expect(escaped).toEqual([]);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "viewer_closed" });
  });

  it("is finished once however many of error, close and CLI frames follow", async () => {
    const world = new World();
    const { connection, done } = await startStream(world, [["content-type", "text/plain"]]);

    connection.destroy(new Error("socket hang up"));
    world.cli.send(FrameType.DATA, 1, text("late"));
    world.cli.send(FrameType.CANCEL, 0);
    await world.advanceUntilDone(done);
    await world.advance(60_000);

    expect(escaped).toEqual([]);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs).toHaveLength(1);
  });
});

describe("a response aborted after its head was committed", () => {
  it("leaves the runtime's stream alone, throws from the handler's last step and still logs the stream", async () => {
    const world = new World();
    const connection = new RuntimeResponseStream();
    const sink = createLambdaSink(connection);
    const done = handleVisitorRequest(visitorEvent(), sink, world.deps());
    await world.settle();
    world.cli.head(200, [["content-type", "text/plain"]]);
    await world.settle();

    world.cli.error("internal");
    await world.advanceUntilDone(done);
    await nextMacrotask();

    expect(connection.destroyed).toBe(false);
    expect(connection.writableEnded).toBe(false);
    expect(escaped).toEqual([]);
    expect(() => sink.throwIfAborted()).toThrow("response aborted");
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "cli_error" });
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(0);
  });

  it("does not throw for a Visitor who already left", async () => {
    const world = new World();
    const connection = new RuntimeResponseStream();
    const sink = createLambdaSink(connection);
    const done = handleVisitorRequest(visitorEvent(), sink, world.deps());
    await world.settle();
    world.cli.head(200, [["content-type", "text/plain"]]);
    await world.settle();

    connection.destroy(new Error("socket hang up"));
    await world.advanceUntilDone(done);
    await nextMacrotask();

    expect(() => sink.throwIfAborted()).not.toThrow();
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ closeReason: "viewer_closed" });
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
  });

  it("leaves a cleanly completed response unerrored", async () => {
    const world = new World();
    const { connection, sink, done } = await startStream(world, [["content-type", "text/plain"]]);
    const streamErrors: Error[] = [];
    connection.on("error", (error) => streamErrors.push(error));

    world.cli.send(FrameType.END, 1);
    await world.advanceUntilDone(done);

    expect(connection.writableEnded).toBe(true);
    expect(streamErrors).toEqual([]);
    expect(() => sink.throwIfAborted()).not.toThrow();
  });
});

describe("the sink's destroy", () => {
  it("ignores an abort that comes after the response ended", () => {
    const connection = new ViewerConnection();
    const sink = createLambdaSink(connection);
    sink.start({ status: 200, headers: {}, cookies: [] });

    sink.end();
    sink.destroy();

    expect(connection.destroyed).toBe(false);
    expect(() => sink.throwIfAborted()).not.toThrow();
  });

  it("does not mark a response that was never started as aborted, so the error page stands", () => {
    const connection = new ViewerConnection();
    const sink = createLambdaSink(connection);

    sink.destroy();

    expect(connection.destroyed).toBe(false);
    expect(() => sink.throwIfAborted()).not.toThrow();
  });

  it("destroys the stream only if the runtime has not flushed the error trailer in time", async () => {
    vi.useFakeTimers();
    try {
      const connection = new RuntimeResponseStream();
      connection.on("error", () => undefined);
      const sink = createLambdaSink(connection);
      sink.start({ status: 200, headers: {}, cookies: [] });
      sink.destroy();
      expect(() => sink.throwIfAborted()).toThrow();

      await vi.advanceTimersByTimeAsync(ABORT_FLUSH_TIMEOUT_MS - 1);
      expect(connection.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the stream alone once the runtime has finished it", async () => {
    vi.useFakeTimers();
    try {
      const connection = new RuntimeResponseStream();
      const sink = createLambdaSink(connection);
      sink.start({ status: 200, headers: {}, cookies: [] });
      sink.destroy();
      expect(() => sink.throwIfAborted()).toThrow();

      connection.emit("finish");
      await vi.advanceTimersByTimeAsync(ABORT_FLUSH_TIMEOUT_MS * 2);
      expect(connection.destroyed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
