import { describe, expect, it } from "vitest";
import { open } from "./support/visitor.ts";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { delay } from "./support/waiting.ts";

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
