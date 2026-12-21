import { CodecError, isU32 } from "./errors.ts";

export const HEADER_BYTES = 14;
/** Largest payload one frame carries; larger bodies are split across `DATA` frames. */
export const MAX_PAYLOAD_BYTES = 100 * 1024;

export const FrameType = {
  REQ_HEAD: 0x01,
  RES_HEAD: 0x02,
  DATA: 0x03,
  END: 0x04,
  CANCEL: 0x05,
  ACK: 0x06,
  PING: 0x07,
  ERROR: 0x08,
} as const;

export type Direction = "to_cli" | "to_bridge";
export type Role = "bridge" | "cli";

/** `type` is a plain number because receivers must carry unknown types through to be ignored. */
export interface Frame {
  type: number;
  direction: Direction;
  streamId: Uint8Array;
  seq: number;
  payload: Uint8Array;
}

const DIRECTION_BIT = 0x01;
const STREAM_ID_BYTES = 8;
const knownTypes: ReadonlySet<number> = new Set(Object.values(FrameType));

export function encodeFrame(frame: Frame): Uint8Array {
  if (frame.payload.length > MAX_PAYLOAD_BYTES) {
    throw new CodecError(
      "too_large",
      `payload of ${frame.payload.length} bytes exceeds ${MAX_PAYLOAD_BYTES}`,
    );
  }
  if (frame.streamId.length !== STREAM_ID_BYTES) {
    throw new CodecError("bad_frame", `stream id must be ${STREAM_ID_BYTES} bytes`);
  }
  if (!isU32(frame.seq)) {
    throw new CodecError("bad_frame", `seq ${frame.seq} is not a u32`);
  }
  if (!Number.isInteger(frame.type) || frame.type < 0 || frame.type > 0xff) {
    throw new CodecError("bad_frame", `type ${frame.type} is not a byte`);
  }
  const out = new Uint8Array(HEADER_BYTES + frame.payload.length);
  out[0] = frame.type;
  out[1] = frame.direction === "to_bridge" ? DIRECTION_BIT : 0;
  out.set(frame.streamId, 2);
  new DataView(out.buffer).setUint32(10, frame.seq);
  out.set(frame.payload, HEADER_BYTES);
  return out;
}

/** The returned `streamId` and `payload` are views into `bytes`. */
export function decodeFrame(bytes: Uint8Array): Frame {
  const frame = decodeHeader(bytes);
  assertPayloadFits(frame.payload);
  return frame;
}

/**
 * Decodes a frame as `role`, returning `undefined` for frames the receiver must drop: its own direction, or an
 * unknown type. Those drops use the header alone, so an oversize frame that is dropped anyway is not an error.
 */
export function receiveFrame(bytes: Uint8Array, role: Role): Frame | undefined {
  const frame = decodeHeader(bytes);
  const ownDirection: Direction = role === "bridge" ? "to_cli" : "to_bridge";
  if (frame.direction === ownDirection) return undefined;
  if (!knownTypes.has(frame.type)) return undefined;
  assertPayloadFits(frame.payload);
  return frame;
}

function decodeHeader(bytes: Uint8Array): Frame {
  if (bytes.length < HEADER_BYTES) {
    throw new CodecError(
      "truncated_frame",
      `frame of ${bytes.length} bytes is shorter than the ${HEADER_BYTES} byte header`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    type: bytes[0]!,
    direction: bytes[1]! & DIRECTION_BIT ? "to_bridge" : "to_cli",
    streamId: bytes.subarray(2, 10),
    seq: view.getUint32(10),
    payload: bytes.subarray(HEADER_BYTES),
  };
}

function assertPayloadFits(payload: Uint8Array): void {
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new CodecError(
      "too_large",
      `payload of ${payload.length} bytes exceeds ${MAX_PAYLOAD_BYTES}`,
    );
  }
}

export function encodeAck(highestContiguousSeq: number): Uint8Array {
  if (!isU32(highestContiguousSeq)) {
    throw new CodecError("bad_ack", `ack seq ${highestContiguousSeq} is not a u32`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, highestContiguousSeq);
  return out;
}

export function decodeAck(payload: Uint8Array): number {
  if (payload.length !== 4) {
    throw new CodecError("bad_ack", `ack payload is ${payload.length} bytes, expected 4`);
  }
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0);
}
