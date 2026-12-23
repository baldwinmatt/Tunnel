import { describe, expect, it } from "vitest";
import { handleVisitorRequest } from "../src/bridge.ts";
import { functionUrlEvent, visitorEvent } from "./support/events.ts";
import { RecordingSink } from "./support/sink.ts";
import { World } from "./support/world.ts";

const QUERY_SECRET = "grant=QUERY-SECRET-VALUE";
const COOKIE_SECRET = "COOKIE-SECRET-VALUE";
const BODY_SECRET = "BODY-SECRET-VALUE";

function sensitiveEvent() {
  return visitorEvent({
    method: "POST",
    rawPath: "/form",
    rawQueryString: QUERY_SECRET,
    cookies: [`sid=${COOKIE_SECRET}`],
    body: Buffer.from(BODY_SECRET).toString("base64"),
    isBase64Encoded: true,
  });
}

describe("per-stream log line", () => {
  it("is exactly one structured line with the spec's fields for a completed stream", async () => {
    const world = new World();
    const { done } = world.request(sensitiveEvent());
    await world.settle();
    world.cli.serve(200, [], [new TextEncoder().encode("response body")]);
    await world.advanceUntilDone(done);

    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toEqual({
      event: "stream",
      requestId: expect.any(String),
      tunnel: "demo",
      visitor: "visitor@example.test",
      status: 200,
      bytes: 13,
      framesLost: 0,
      duplicatesDropped: 0,
      closeReason: "complete",
      coldStart: false,
      secretsMs: expect.any(Number),
      registryMs: expect.any(Number),
      connectMs: expect.any(Number),
      subscribeMs: expect.any(Number),
      publishMs: expect.any(Number),
      firstFrameMs: expect.any(Number),
      durationMs: expect.any(Number),
    });
  });

  it("attributes setup time to the phase that spent it", async () => {
    const world = new World();
    world.registryDelayMs = 110;
    world.connectDelayMs = 220;
    world.subscribeDelayMs = 330;
    world.publishDelayMs = 440;
    const { done } = world.request(sensitiveEvent());
    await world.advance(2_000);
    world.cli.serve(200, [], [new TextEncoder().encode("ok")]);
    await world.advanceUntilDone(done);

    expect(world.logs[0]).toMatchObject({
      secretsMs: 0,
      registryMs: 110,
      connectMs: 220,
      subscribeMs: 330,
      publishMs: 440,
    });
    expect(world.logs[0]!.firstFrameMs).toBeGreaterThanOrEqual(440);
  });

  it("adds up the connect attempts when the first connection was unusable", async () => {
    const world = new World();
    world.connectDelayMs = 150;
    world.connectFailures = 1;
    const { done } = world.request(sensitiveEvent());
    await world.advance(1_000);
    world.cli.serve(200, [], [new TextEncoder().encode("ok")]);
    await world.advanceUntilDone(done);

    expect(world.logs[0]).toMatchObject({ connectMs: 300 });
  });

  it("omits subscribeMs when the subscription failed on both connections", async () => {
    const world = new World();
    world.subscribeFailures = 2;
    const { done } = world.request(sensitiveEvent());
    await world.advanceUntilDone(done);

    expect(world.logs[0]).toMatchObject({ closeReason: "connect_failed" });
    expect(world.logs[0]).not.toHaveProperty("subscribeMs");
  });

  it("reports coldStart on the first invocation of the environment only", async () => {
    const world = new World();
    world.coldStart = true;
    for (let invocation = 0; invocation < 2; invocation++) {
      const { done } = world.request(sensitiveEvent());
      await world.settle();
      world.cli.serve(200, [], [new TextEncoder().encode("ok")]);
      await world.advanceUntilDone(done);
    }

    expect(world.logs.map((line) => line.coldStart)).toEqual([true, false]);
  });

  it("counts a request turned away at the edge as the environment's first invocation", async () => {
    const world = new World();
    world.coldStart = true;
    const turnedAway = world.request(functionUrlEvent());
    await world.advanceUntilDone(turnedAway.done);
    const { done } = world.request(sensitiveEvent());
    await world.advanceUntilDone(done);

    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ coldStart: false });
  });

  it("leaves out the phases a request never reached", async () => {
    const world = new World();
    world.registry.delete("demo");
    const { done } = world.request(sensitiveEvent());
    await world.advanceUntilDone(done);

    const line = world.logs[0]!;
    expect(line).toMatchObject({ coldStart: false, secretsMs: 0, registryMs: 0 });
    expect(line).not.toHaveProperty("connectMs");
    expect(line).not.toHaveProperty("subscribeMs");
    expect(line).not.toHaveProperty("firstFrameMs");
  });

  it("is written once for requests answered with a page too", async () => {
    const world = new World();
    world.registry.delete("demo");
    const { done } = world.request(sensitiveEvent());
    await world.advanceUntilDone(done);
    expect(world.logs).toHaveLength(1);
    expect(world.logs[0]).toMatchObject({ status: 404, closeReason: "offline" });
  });

  it.each(["complete", "aborted", "page", "offline"])(
    "never holds a query string, cookie value or body (%s)",
    async (scenario) => {
      const world = new World();
      if (scenario === "offline") world.registry.delete("demo");
      const { done } = world.request(sensitiveEvent());
      await world.settle();
      if (scenario === "complete")
        world.cli.serve(
          200,
          [["set-cookie", `c=${COOKIE_SECRET}`]],
          [new TextEncoder().encode(BODY_SECRET)],
        );
      if (scenario === "aborted") world.lostConnection();
      if (scenario === "page") world.cli.error("busy");
      await world.advanceUntilDone(done);

      const everything = JSON.stringify(world.logs);
      expect(world.logs.length).toBeGreaterThan(0);
      for (const secret of [QUERY_SECRET, "QUERY-SECRET", COOKIE_SECRET, BODY_SECRET, "/form?"]) {
        expect(everything).not.toContain(secret);
      }
    },
  );

  it("records an unexpected failure by reason only, never its message", async () => {
    const world = new World();
    const deps = world.deps();
    deps.registry = { read: () => Promise.reject(new Error(`boom ${QUERY_SECRET}`)) };
    const sink = new RecordingSink();
    await handleVisitorRequest(sensitiveEvent(), sink, deps);
    expect(sink.head?.status).toBe(502);
    expect(JSON.stringify(world.logs)).not.toContain("boom");
    expect(world.logs[0]).toMatchObject({ closeReason: "internal_error" });
  });
});
