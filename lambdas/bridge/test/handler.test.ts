import { FrameType } from "@tunnel/codec";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InvocationContext } from "../src/lambda-sink.ts";
import { HANDLER_CEILING_GRACE_MS, MAX_STREAM_DURATION_MS } from "../src/limits.ts";
import type { BridgeDeps } from "../src/ports.ts";
import type { FunctionUrlEvent } from "../src/request.ts";
import { visitorEvent } from "./support/events.ts";
import { World } from "./support/world.ts";

const wiring = vi.hoisted(() => ({ deps: undefined as BridgeDeps | undefined }));
vi.mock("../src/runtime.ts", () => ({ createRuntimeDeps: () => wiring.deps }));

type StreamingHandler = (
  event: FunctionUrlEvent,
  responseStream: Writable,
  context: InvocationContext,
) => Promise<void>;

class ResponseStream extends Writable {
  written = 0;

  constructor() {
    super({
      write: (chunk: Buffer, _encoding, callback) => {
        this.written += chunk.length;
        callback();
      },
    });
    this.on("error", () => undefined);
  }
}

function invocationContext(): InvocationContext {
  return { callbackWaitsForEmptyEventLoop: true };
}

async function loadHandler(world: World): Promise<StreamingHandler> {
  wiring.deps = world.deps();
  vi.resetModules();
  Object.assign(globalThis, {
    awslambda: {
      streamifyResponse: (handler: StreamingHandler) => handler,
      HttpResponseStream: { from: (stream: Writable) => stream },
    },
  });
  return (await import("../src/handler.ts")).handler as unknown as StreamingHandler;
}

/** Starts a request through the handler up to its committed head; `outcome` is how the handler settles. */
async function serveUntilHead(
  world: World,
  responseStream: Writable,
): Promise<{ outcome: Promise<string> }> {
  const handler = await loadHandler(world);
  const outcome = handler(visitorEvent(), responseStream, invocationContext()).then(
    () => "resolved",
    (error: Error) => error.message,
  );
  await world.settle();
  world.cli.head(200, [["content-type", "text/plain"]]);
  await world.settle();
  return { outcome };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "awslambda");
});

describe("the Lambda handler", () => {
  it("rejects once a response aborted after its head was sent, so the runtime fails the invocation", async () => {
    const world = new World();
    const { outcome } = await serveUntilHead(world, new ResponseStream());

    world.cli.error("internal");
    await world.advance(1_000);

    await expect(outcome).resolves.toBe("response aborted");
  });

  it("resolves after a response that completed", async () => {
    const world = new World();
    const { outcome } = await serveUntilHead(world, new ResponseStream());

    world.cli.send(FrameType.END, 1);
    await world.advance(1_000);

    await expect(outcome).resolves.toBe("resolved");
  });

  it("resolves when the Visitor left mid-stream", async () => {
    const world = new World();
    const responseStream = new ResponseStream();
    const { outcome } = await serveUntilHead(world, responseStream);

    responseStream.destroy(new Error("socket hang up"));
    await world.advance(1_000);

    await expect(outcome).resolves.toBe("resolved");
  });

  it("does not wait for the event loop to empty", async () => {
    const world = new World();
    const handler = await loadHandler(world);
    const context = invocationContext();

    const done = handler(visitorEvent(), new ResponseStream(), context);
    await world.advanceUntilDone(done.catch(() => undefined));

    expect(context.callbackWaitsForEmptyEventLoop).toBe(false);
  });

  describe("releases the broker connection before the invocation settles", () => {
    it("after a response that completed", async () => {
      const world = new World();
      const { outcome } = await serveUntilHead(world, new ResponseStream());
      world.cli.send(FrameType.END, 1);
      await world.advance(1_000);

      await expect(outcome).resolves.toBe("resolved");
      expect(world.releases).toBe(1);
    });

    it("after a response that aborted", async () => {
      const world = new World();
      const { outcome } = await serveUntilHead(world, new ResponseStream());
      world.cli.error("internal");
      await world.advance(1_000);

      await expect(outcome).resolves.toBe("response aborted");
      expect(world.releases).toBe(1);
    });

    it("after the Visitor left mid-stream", async () => {
      const world = new World();
      const responseStream = new ResponseStream();
      const { outcome } = await serveUntilHead(world, responseStream);
      responseStream.destroy(new Error("socket hang up"));
      await world.advance(1_000);

      await expect(outcome).resolves.toBe("resolved");
      expect(world.releases).toBe(1);
    });

    it("after the head deadline passed with no response head", async () => {
      const world = new World();
      const handler = await loadHandler(world);
      const outcome = handler(visitorEvent(), new ResponseStream(), invocationContext()).then(
        () => "resolved",
        (error: Error) => error.message,
      );
      await world.advance(60_000);

      await expect(outcome).resolves.toBe("resolved");
      expect(world.releases).toBe(1);
    });
  });

  describe("the handler ceiling", () => {
    it("ends an invocation whose request never settles, a few seconds after the 880 s cut", async () => {
      const world = new World();
      world.registryHangs = 1;
      const handler = await loadHandler(world);
      const responseStream = new ResponseStream();
      let settled = false;
      const outcome = handler(visitorEvent(), responseStream, invocationContext()).then(() => {
        settled = true;
      });

      await world.advance(MAX_STREAM_DURATION_MS);
      expect(settled).toBe(false);
      await world.advance(HANDLER_CEILING_GRACE_MS);

      await outcome;
      expect(responseStream.writableEnded).toBe(true);
      expect(world.releases).toBe(1);
    });

    it("drops what the abandoned request writes after the ceiling", async () => {
      const world = new World();
      world.registryHangs = 1;
      const handler = await loadHandler(world);
      const responseStream = new ResponseStream();
      const outcome = handler(visitorEvent(), responseStream, invocationContext());

      await world.advance(MAX_STREAM_DURATION_MS + HANDLER_CEILING_GRACE_MS);
      await outcome;
      world.hungReads.splice(0).forEach((release) => release());
      await world.advance(60_000);

      expect(responseStream.written).toBe(0);
    });
  });
});
