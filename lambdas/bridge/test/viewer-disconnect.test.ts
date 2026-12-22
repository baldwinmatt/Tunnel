import { FrameType } from "@tunnel/codec";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { createLambdaSink } from "../src/lambda-sink.ts";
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
  it("destroys the response stream with an error and still logs the stream", async () => {
    const world = new World();
    const { connection, done } = await startStream(world, [["content-type", "text/plain"]]);
    const streamErrors: Error[] = [];
    connection.on("error", (error) => streamErrors.push(error));

    world.cli.error("internal");
    await world.advanceUntilDone(done);

    expect(connection.destroyed).toBe(true);
    expect(streamErrors).toHaveLength(1);
    expect(escaped).toEqual([]);
    expect(world.logs[0]).toMatchObject({ closeReason: "cli_error" });
  });

  it("leaves a cleanly completed response unerrored", async () => {
    const world = new World();
    const { connection, done } = await startStream(world, [["content-type", "text/plain"]]);
    const streamErrors: Error[] = [];
    connection.on("error", (error) => streamErrors.push(error));

    world.cli.send(FrameType.END, 1);
    await world.advanceUntilDone(done);

    expect(connection.writableEnded).toBe(true);
    expect(streamErrors).toEqual([]);
  });
});

describe("the sink's destroy", () => {
  it("does not error a response that was ended and not yet finished", () => {
    const connection = new ViewerConnection();
    const sink = createLambdaSink(connection);
    const streamErrors: Error[] = [];
    connection.on("error", (error) => streamErrors.push(error));
    sink.start({ status: 200, headers: {}, cookies: [] });

    sink.end();
    sink.destroy();

    expect(connection.destroyed).toBe(false);
    expect(streamErrors).toEqual([]);
  });

  it("destroys a response that was never started", () => {
    const connection = new ViewerConnection();
    const sink = createLambdaSink(connection);
    connection.on("error", () => undefined);

    sink.destroy();

    expect(connection.destroyed).toBe(true);
  });
});
