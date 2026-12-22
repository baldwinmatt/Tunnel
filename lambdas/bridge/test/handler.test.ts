import { FrameType } from "@tunnel/codec";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BridgeDeps } from "../src/ports.ts";
import type { FunctionUrlEvent } from "../src/request.ts";
import { visitorEvent } from "./support/events.ts";
import { World } from "./support/world.ts";

const wiring = vi.hoisted(() => ({ deps: undefined as BridgeDeps | undefined }));
vi.mock("../src/runtime.ts", () => ({ createRuntimeDeps: () => wiring.deps }));

type StreamingHandler = (event: FunctionUrlEvent, responseStream: Writable) => Promise<void>;

class ResponseStream extends Writable {
  constructor() {
    super({ write: (_chunk, _encoding, callback) => callback() });
    this.on("error", () => undefined);
  }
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
  const outcome = handler(visitorEvent(), responseStream).then(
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
});
