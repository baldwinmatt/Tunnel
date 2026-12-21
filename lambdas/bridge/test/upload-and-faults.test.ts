import { FrameType } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { visitorEvent } from "./support/events.ts";
import { World } from "./support/world.ts";

const MB = 1024 * 1024;

describe("request upload", () => {
  it("sends a 4 MB body in order under the IoT limits, never more than four frames ahead of the ACKs", async () => {
    const world = new World();
    const body = Buffer.alloc(4 * MB, 0x5a);
    world.request(
      visitorEvent({ method: "POST", body: body.toString("base64"), isBase64Encoded: true }),
    );
    await world.settle();

    let worstLead = 0;
    const step = world.scheduler.now();
    while (world.cli.framesOfType(FrameType.END).length === 0) {
      await world.advance(20);
      const sent = world.cli.received.filter(
        (f) => f.type !== FrameType.ACK && f.type !== FrameType.PING,
      ).length;
      const acked = highestAck(world);
      worstLead = Math.max(worstLead, sent - (acked + 1));
      if (world.scheduler.now() - step > 60_000) throw new Error("upload stalled");
    }
    world.cli.send(FrameType.END, 0);

    const content = world.cli.received.filter((frame) =>
      ([FrameType.REQ_HEAD, FrameType.DATA, FrameType.END] as number[]).includes(frame.type),
    );
    expect(content.map((frame) => frame.seq)).toEqual(content.map((_, index) => index));
    const received = Buffer.concat(
      content.filter((frame) => frame.type === FrameType.DATA).map((frame) => frame.payload),
    );
    expect(received.equals(body)).toBe(true);
    expect(worstLead).toBeLessThanOrEqual(4);
    expect(world.broker.stats.droppedByRate).toBe(0);
    expect(world.broker.stats.droppedByBytes).toBe(0);
    expect(world.broker.stats.tooLarge).toBe(0);
  });

  it("fails with the 504 timeout page when the body is not through 30 s after the request", async () => {
    const world = new World();
    const body = Buffer.alloc(MB).toString("base64");
    const { sink, done } = world.request(
      visitorEvent({ method: "POST", body, isBase64Encoded: true }),
    );
    await world.settle();
    world.cli.autoAck = false;
    world.cli.send(FrameType.ACK, 0, new Uint8Array([0, 0, 0, 0]));
    for (let elapsed = 0; elapsed < 25_000; elapsed += 5_000) {
      await world.advance(5_000);
      world.cli.send(FrameType.PING, 0);
    }
    expect(sink.head).toBeUndefined();
    await world.advance(5_000);
    world.cli.send(FrameType.PING, 0);
    await world.advanceUntilDone(done);
    expect(sink.head?.status).toBe(504);
    expect(world.cli.framesOfType(FrameType.CANCEL)).toHaveLength(1);
    expect(world.logs[0]!.closeReason).toBe("request_body_timeout");
  });
});

function highestAck(world: World): number {
  return world.cli.sentAcks.reduce((max, ack) => Math.max(max, ack), -1);
}

describe("response under broker faults", () => {
  const chunks = Array.from({ length: 40 }, (_, index) => new Uint8Array(1_000).fill(index + 1));
  const expected = Buffer.concat(chunks);

  async function transfer(seed: bigint, faults: Parameters<World["setFaultsFor"]>[1]) {
    const world = new World({
      broker: { seed, limits: { maxPublishesPerSec: Infinity, maxBytesPerSec: Infinity } },
    });
    const { sink, done } = world.request(visitorEvent());
    await world.settle();
    world.setFaultsFor("t/v1/demo/s/+", faults);
    world.cli.serve(200, [], chunks);
    await world.advanceUntilDone(done);
    return { world, sink };
  }

  it.each(Array.from({ length: 25 }, (_, seed) => BigInt(seed)))(
    "delivers every byte intact under reorder and duplication (seed %i)",
    async (seed) => {
      const { sink } = await transfer(seed, {
        reorderRate: 0.3,
        reorderDelay: 400_000,
        duplicateRate: 0.3,
        delayMin: 5_000,
        delayMax: 60_000,
      });
      expect(sink.destroyed).toBe(false);
      expect(sink.ended).toBe(true);
      expect(sink.body().equals(expected)).toBe(true);
    },
  );

  it.each(Array.from({ length: 25 }, (_, seed) => BigInt(seed)))(
    "either delivers intact or aborts, never corrupt data, when frames are dropped (seed %i)",
    async (seed) => {
      const { sink, world } = await transfer(seed, { dropRate: 0.05, duplicateRate: 0.2 });
      if (sink.head?.status !== 200) {
        expect(sink.head?.status).toBe(502);
        expect(sink.text()).toBe("PAGE:error");
        expect(world.logs[0]!.closeReason).not.toBe("complete");
        return;
      }
      const delivered = sink.body();
      expect(expected.subarray(0, delivered.length).equals(delivered)).toBe(true);
      if (sink.ended) {
        expect(delivered.equals(expected)).toBe(true);
      } else {
        expect(sink.destroyed).toBe(true);
        expect(world.logs[0]!.closeReason).not.toBe("complete");
      }
    },
  );
});
