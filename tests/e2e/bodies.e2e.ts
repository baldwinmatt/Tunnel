import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { FrameType } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import type { TracedFrame } from "./support/bridge.ts";
import { open } from "./support/visitor.ts";
import { digest, patternBlock, patternDigest } from "./support/pattern.ts";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { delay, eventually } from "./support/waiting.ts";

stopRigsAfterEachTest();

const SEND_WINDOW = 4;
const MEGABYTE = 1024 * 1024;
const REQUEST_FRAME_TYPES: ReadonlySet<number> = new Set([
  FrameType.REQ_HEAD,
  FrameType.DATA,
  FrameType.END,
]);

/** The most request frames the bridge had published but the CLI had not yet acknowledged. */
function maxUnacknowledged(trace: readonly TracedFrame[]): number {
  let highestAcked = -1;
  let widest = 0;
  for (const frame of trace) {
    if (frame.type === FrameType.ACK && frame.direction === "to_bridge") {
      highestAcked = Math.max(highestAcked, frame.ack ?? -1);
    }
    const sendsRequest = REQUEST_FRAME_TYPES.has(frame.type);
    if (frame.direction === "to_cli" && sendsRequest) {
      widest = Math.max(widest, frame.seq - highestAcked);
    }
  }
  return widest;
}

describe("request bodies", () => {
  it("uploads 3 MB through the ACK window and delivers it intact after END", async () => {
    const upload = randomBytes(3 * MEGABYTE);
    const rig = await startRig({
      speedup: 5,
      origin: (request, response) => {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ bytes: request.body.length, sha256: digest(request.body) }));
      },
    });

    const startedAt = performance.now();
    const answer = await rig.visit({
      method: "POST",
      path: "/upload",
      headers: { "content-type": "application/octet-stream" },
      body: upload,
    });
    const elapsedMs = performance.now() - startedAt;

    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body.toString())).toEqual({
      bytes: upload.length,
      sha256: digest(upload),
    });
    expect(rig.origin.requests[0]!.headers["content-length"]).toBe(String(upload.length));

    expect(maxUnacknowledged(rig.bridge.trace)).toBeLessThanOrEqual(SEND_WINDOW);
    const acks = rig.bridge.trace.filter((frame) => frame.type === FrameType.ACK);
    expect(acks.length).toBeGreaterThanOrEqual(7);
    // 3 MB at about 400 KB/s of protocol time is 7.5 s; the clock runs `speedup` times faster.
    const pacedMs = (((3 * MEGABYTE) / (400 * 1024)) * 1000) / rig.speedup;
    expect(elapsedMs).toBeGreaterThan(pacedMs * 0.8);
  });

  it("downloads 20 MB, withholding ACKs while the Visitor is not reading", async () => {
    const blocks = 20;
    const speedup = 10;
    const rig = await startRig({
      speedup,
      origin: async (_request, response, onAbort) => {
        let aborted = false;
        onAbort(() => (aborted = true));
        response.writeHead(200, { "content-type": "application/octet-stream" });
        for (let index = 0; index < blocks && !aborted; index += 1) {
          if (!response.write(patternBlock(index))) await once(response, "drain");
        }
        response.end();
      },
    });

    const { response } = open(rig.bridge.url, { path: "/big" });
    const incoming = await response;
    incoming.pause();

    const acksSent = () =>
      rig.bridge.trace.filter((f) => f.type === FrameType.ACK && f.direction === "to_cli").length;
    // Backpressure reaches the bridge once the socket buffers fill; ACKs then stop.
    let before = -1;
    await eventually("the ACKs to stop while the Visitor is paused", async () => {
      before = acksSent();
      await delay(200);
      return acksSent() === before && before > 0 ? true : undefined;
    });
    expect(rig.origin.aborted).toBe(0);

    const received = createHash("sha256");
    let total = 0;
    incoming.on("data", (chunk: Buffer) => {
      total += chunk.length;
      received.update(chunk);
    });
    incoming.resume();
    await once(incoming, "end");

    expect(total).toBe(blocks * MEGABYTE);
    expect(received.digest("hex")).toBe(patternDigest(blocks));
    expect(acksSent()).toBeGreaterThan(before);
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({
      status: 200,
      closeReason: "complete",
      bytes: blocks * MEGABYTE,
    });
  });
});
