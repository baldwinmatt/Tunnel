import { describe, expect, it } from "vitest";
import { once } from "node:events";
import { VISITOR, type Bridge } from "./support/bridge.ts";
import { closed, open } from "./support/visitor.ts";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { delay, eventually } from "./support/waiting.ts";

stopRigsAfterEachTest();

describe("server-sent events", () => {
  it("passes events for 40 s of protocol time and ends cleanly", async () => {
    const speedup = 10;
    const eventsEverySeconds = 5;
    const events = 8;
    const rig = await startRig({
      speedup,
      origin: async (_request, response, onAbort) => {
        let aborted = false;
        onAbort(() => (aborted = true));
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        for (let n = 1; n <= events && !aborted; n += 1) {
          response.write(`id: ${n}\ndata: event ${n}\n\n`);
          await delay((eventsEverySeconds * 1000) / speedup);
        }
        response.end();
      },
    });

    const { response } = open(rig.bridge.url, {
      path: "/events",
      headers: { accept: "text/event-stream" },
    });
    const incoming = await response;
    const arrivals: { text: string; atMs: number }[] = [];
    const startedAt = performance.now();
    incoming.on("data", (chunk: Buffer) =>
      arrivals.push({ text: chunk.toString(), atMs: performance.now() - startedAt }),
    );
    await new Promise<void>((resolve) => incoming.on("close", resolve));

    expect(incoming.statusCode).toBe(200);
    expect(incoming.complete).toBe(true);
    const received = arrivals.map((arrival) => arrival.text).join("");
    for (let n = 1; n <= events; n += 1) expect(received).toContain(`data: event ${n}\n\n`);
    // The events were spread over the stream, not delivered as one burst at the end.
    const spreadMs = arrivals.at(-1)!.atMs - arrivals[0]!.atMs;
    expect(spreadMs).toBeGreaterThan((((events - 1) * eventsEverySeconds * 1000) / speedup) * 0.7);

    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "complete" });
  });
});

describe("server-sent events while the Origin is quiet or the Visitor loses access", () => {
  const eventStream = (rigSpeedup: number, quietForProtocolMs: number) =>
    startRig({
      speedup: rigSpeedup,
      origin: async (_request, response, onAbort) => {
        let aborted = false;
        onAbort(() => (aborted = true));
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write("data: first\n\n");
        await delay(quietForProtocolMs / rigSpeedup);
        if (!aborted) response.write("data: second\n\n");
        await delay(10_000);
        response.end();
      },
    });

  it("shows a keepalive comment to the Visitor during a quiet gap over 15 s", async () => {
    const speedup = 10;
    const rig = await eventStream(speedup, 20_000);
    const { response } = open(rig.bridge.url, {
      path: "/quiet",
      headers: { accept: "text/event-stream" },
    });
    const incoming = await response;
    let received = "";
    incoming.on("data", (chunk: Buffer) => (received += chunk.toString()));

    await eventually("a keepalive and the second event", () =>
      received.includes(": keepalive\n\n") && received.includes("data: second") ? true : undefined,
    );
    expect(received.indexOf(": keepalive")).toBeGreaterThan(received.indexOf("data: first"));
    expect(received.indexOf(": keepalive")).toBeLessThan(received.indexOf("data: second"));
    incoming.destroy();
  });

  for (const [title, revoke] of [
    ["the Visitor is removed", (bridge: Bridge) => bridge.removeVisitor(VISITOR)],
    ["the kill flag is set", (bridge: Bridge) => bridge.setKilled(true)],
  ] as const) {
    it(`ends the stream within 30 s of protocol time when ${title}`, async () => {
      const speedup = 10;
      const rig = await eventStream(speedup, 100_000);
      const { response } = open(rig.bridge.url, {
        path: "/revoked",
        headers: { accept: "text/event-stream" },
      });
      const incoming = await response;
      const hasClosed = closed(incoming);
      await once(incoming, "data");

      const revokedAt = performance.now();
      revoke(rig.bridge);
      await hasClosed;

      expect(incoming.complete).toBe(false);
      expect(performance.now() - revokedAt).toBeLessThan(31_000 / speedup + 1_500);
      const reason = title.includes("kill") ? "killed" : "visitor_removed";
      await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
      expect(rig.bridge.logs.at(-1)).toMatchObject({ closeReason: reason });
    });
  }
});
