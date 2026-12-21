import { describe, expect, it } from "vitest";
import {
  CodecError,
  FrameType,
  MAX_PAYLOAD_BYTES,
  decodeAck,
  decodeFrame,
  encodeAck,
  encodeFrame,
  receiveFrame,
  type Frame,
} from "../src/index.ts";

const streamId = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

function frame(overrides: Partial<Frame> = {}): Frame {
  return {
    type: FrameType.DATA,
    direction: "to_cli",
    streamId,
    seq: 1,
    payload: new Uint8Array([9]),
    ...overrides,
  };
}

describe("encodeFrame", () => {
  it("lays out type, flags, stream id and big-endian seq", () => {
    const bytes = encodeFrame(frame({ direction: "to_bridge", seq: 0x01020304 }));
    expect(Buffer.from(bytes).toString("hex")).toBe(
      "0301" + "0102030405060708" + "01020304" + "09",
    );
  });

  it("rejects a payload over the cap", () => {
    expect(() =>
      encodeFrame(frame({ payload: new Uint8Array(MAX_PAYLOAD_BYTES + 1) })),
    ).toThrowError(expect.objectContaining({ code: "too_large" }));
  });

  it("accepts a payload exactly at the cap", () => {
    const bytes = encodeFrame(frame({ payload: new Uint8Array(MAX_PAYLOAD_BYTES) }));
    expect(bytes.length).toBe(14 + MAX_PAYLOAD_BYTES);
  });

  it.each([-1, 2 ** 32, 1.5])("rejects seq %s", (seq) => {
    expect(() => encodeFrame(frame({ seq }))).toThrowError(CodecError);
  });

  it("rejects a stream id that is not 8 bytes", () => {
    expect(() => encodeFrame(frame({ streamId: new Uint8Array(7) }))).toThrowError(CodecError);
  });
});

describe("decodeFrame", () => {
  it.each([0, 1, 13])("rejects a %i byte frame as truncated", (length) => {
    expect(() => decodeFrame(new Uint8Array(length))).toThrowError(
      expect.objectContaining({ code: "truncated_frame" }),
    );
  });

  it("rejects a payload over the cap", () => {
    expect(() => decodeFrame(new Uint8Array(14 + MAX_PAYLOAD_BYTES + 1))).toThrowError(
      expect.objectContaining({ code: "too_large" }),
    );
  });

  it("ignores reserved flag bits", () => {
    const bytes = encodeFrame(frame({ direction: "to_cli" }));
    bytes[1] = 0b1111_1110;
    expect(decodeFrame(bytes).direction).toBe("to_cli");
  });

  it("reads the seq as unsigned", () => {
    const bytes = encodeFrame(frame({ seq: 2 ** 32 - 1 }));
    expect(decodeFrame(bytes).seq).toBe(2 ** 32 - 1);
  });
});

describe("receiveFrame", () => {
  it("accepts frames sent toward the receiver's role", () => {
    expect(receiveFrame(encodeFrame(frame({ direction: "to_cli" })), "cli")).toBeDefined();
    expect(receiveFrame(encodeFrame(frame({ direction: "to_bridge" })), "bridge")).toBeDefined();
  });

  it("drops frames travelling in the receiver's own direction", () => {
    expect(receiveFrame(encodeFrame(frame({ direction: "to_bridge" })), "cli")).toBeUndefined();
    expect(receiveFrame(encodeFrame(frame({ direction: "to_cli" })), "bridge")).toBeUndefined();
  });

  it("drops unknown types, including the reserved WebSocket types", () => {
    for (const type of [0x00, 0x09, 0x10, 0x11, 0x12, 0xff]) {
      expect(receiveFrame(encodeFrame(frame({ type })), "cli")).toBeUndefined();
    }
  });

  it("drops oversize own-direction and unknown-type frames before checking length", () => {
    const oversize = (header: Frame) => {
      const bytes = new Uint8Array(14 + MAX_PAYLOAD_BYTES + 1);
      bytes.set(encodeFrame({ ...header, payload: new Uint8Array(0) }));
      return bytes;
    };
    expect(receiveFrame(oversize(frame({ direction: "to_bridge" })), "cli")).toBeUndefined();
    expect(receiveFrame(oversize(frame({ type: 0x10 })), "cli")).toBeUndefined();
  });

  it("still rejects an oversize frame that would be accepted", () => {
    const bytes = new Uint8Array(14 + MAX_PAYLOAD_BYTES + 1);
    bytes.set(encodeFrame(frame({ payload: new Uint8Array(0) })));
    expect(() => receiveFrame(bytes, "cli")).toThrowError(
      expect.objectContaining({ code: "too_large" }),
    );
  });

  it("still rejects a truncated frame", () => {
    expect(() => receiveFrame(new Uint8Array(5), "cli")).toThrowError(CodecError);
  });
});

describe("ack payload", () => {
  it("round-trips a big-endian u32", () => {
    expect(Buffer.from(encodeAck(0x01020304)).toString("hex")).toBe("01020304");
    expect(decodeAck(encodeAck(2 ** 32 - 1))).toBe(2 ** 32 - 1);
  });

  it.each([0, 3, 5])("rejects a %i byte ack", (length) => {
    expect(() => decodeAck(new Uint8Array(length))).toThrowError(
      expect.objectContaining({ code: "bad_ack" }),
    );
  });
});
