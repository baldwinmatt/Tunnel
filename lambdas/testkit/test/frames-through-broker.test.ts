import { FrameType, decodeFrame, encodeFrame, receiveFrame, type Frame } from "@tunnel/codec";
import { describe, expect, it } from "vitest";
import { FakeBroker, millis, seconds } from "../src/index.ts";

const streamId = new Uint8Array([0xab, 0xab, 0xab, 0xab, 0xab, 0xab, 0xab, 0xab]);
const STREAM_TOPIC = "t/v1/demo/s/abababababababab";
const REQ_TOPIC = "t/v1/demo/g/1/req";

function dataFrame(seq: number): Frame {
  return {
    type: FrameType.DATA,
    direction: "to_bridge",
    streamId,
    seq,
    payload: new Uint8Array([seq, seq, seq]),
  };
}

describe("codec frames across the fake broker", () => {
  it("arrive byte for byte, with duplicates and reordering visible by seq", () => {
    const broker = new FakeBroker({
      seed: 5n,
      limits: { maxPublishesPerSec: Infinity, maxBytesPerSec: Infinity },
      faults: { duplicateRate: 0.3, reorderRate: 0.3, reorderDelay: millis(300) },
    });
    const bridge = broker.connect();
    const cli = broker.connect();
    broker.subscribe(bridge, STREAM_TOPIC);
    for (let seq = 0; seq < 40; seq++) {
      broker.publish(cli, STREAM_TOPIC, encodeFrame(dataFrame(seq)), millis(seq * 20));
    }

    const received = broker.takeDue(seconds(10)).map((delivery) => decodeFrame(delivery.payload));
    for (const frame of received) {
      expect(frame).toEqual(dataFrame(frame.seq));
    }
    expect(new Set(received.map((frame) => frame.seq)).size).toBe(40);
    expect(received.length).toBeGreaterThan(40);
    expect(received.map((frame) => frame.seq)).not.toEqual(
      [...received.map((f) => f.seq)].sort((a, b) => a - b),
    );
  });

  it("are dropped by a receiver that sees its own direction bit", () => {
    const broker = new FakeBroker();
    const cli = broker.connect();
    const bridge = broker.connect();
    broker.subscribe(cli, REQ_TOPIC);
    broker.publish(bridge, REQ_TOPIC, encodeFrame({ ...dataFrame(0), direction: "to_cli" }), 0);

    const [delivery] = broker.takeDue(millis(1));
    expect(receiveFrame(delivery!.payload, "cli")).toBeDefined();
    expect(receiveFrame(delivery!.payload, "bridge")).toBeUndefined();
  });
});
