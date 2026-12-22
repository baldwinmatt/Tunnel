import { once } from "node:events";
import { FrameType } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { patternBlock } from "./support/pattern.ts";
import { startRig, stopRigsAfterEachTest } from "./support/rig.ts";
import { closed, open } from "./support/visitor.ts";
import { delay } from "./support/waiting.ts";

stopRigsAfterEachTest();

describe("peers that go away", () => {
  it("aborts the Origin request when the Visitor leaves mid-download", async () => {
    const block = patternBlock(0);
    const rig = await startRig({
      origin: async (_request, response, onAbort) => {
        let aborted = false;
        onAbort(() => (aborted = true));
        response.writeHead(200, { "content-type": "application/octet-stream" });
        while (!aborted) {
          if (!response.write(block)) await once(response, "drain");
        }
      },
    });

    const { clientRequest, response } = open(rig.bridge.url, { path: "/endless" });
    const incoming = await response;
    await once(incoming, "data");
    clientRequest.destroy();

    await rig.origin.waitForAborted(1);
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "viewer_closed" });
    const cancels = rig.bridge.trace.filter(
      (frame) => frame.direction === "to_cli" && frame.type === FrameType.CANCEL,
    );
    expect(cancels).toHaveLength(1);
  });

  it("fails the stream by silence when the CLI is killed mid-stream", async () => {
    const speedup = 10;
    const silenceMs = 45_000 / speedup;
    const rig = await startRig({
      speedup,
      origin: async (_request, response, onAbort) => {
        let aborted = false;
        onAbort(() => (aborted = true));
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (let n = 0; !aborted; n += 1) {
          response.write(`data: ${n}\n\n`);
          await delay(50);
        }
      },
    });

    const { response } = open(rig.bridge.url, {
      path: "/events",
      headers: { accept: "text/event-stream" },
    });
    const incoming = await response;
    await once(incoming, "data");
    const hasClosed = closed(incoming);

    const killedAt = performance.now();
    await rig.cli.kill();
    await hasClosed;
    const silentForMs = performance.now() - killedAt;

    expect(incoming.complete).toBe(false);
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "silence" });
    // The deadline runs from the CLI's last frame, which was at most one PING interval before the kill.
    expect(silentForMs).toBeGreaterThan(silenceMs * 0.4);
    expect(silentForMs).toBeLessThan(silenceMs + 3_000);
  });

  it("has the CLI abort the Origin request when the bridge stops sending ACKs and PINGs", async () => {
    const speedup = 10;
    const rig = await startRig({
      speedup,
      origin: (_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.write("first chunk, then nothing");
      },
    });
    rig.bridge.faults.dropControlToCli = true;

    const { response } = open(rig.bridge.url, { path: "/stalled" });
    const incoming = await response;
    const hasClosed = closed(incoming);

    await hasClosed;
    await rig.origin.waitForAborted(1);
    expect(incoming.complete).toBe(false);
    await rig.cli.waitForLine("the lease warning", (line) => line.includes("lease expired"));
    const logged = await rig.bridge.waitForLog("the stream log", (l) => l.event === "stream");
    expect(logged).toMatchObject({ status: 200, closeReason: "cli_cancel" });
  });
});
