import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FrameType,
  decodeAck,
  decodeErrorPayload,
  decodeFrame,
  decodeRequestHead,
  decodeResponseHead,
  encodeAck,
  encodeErrorPayload,
  encodeFrame,
  encodeRequestHead,
  encodeResponseHead,
  receiveFrame,
  type Direction,
  type ErrorPayload,
  type RequestHead,
  type ResponseHead,
  type Role,
} from "../src/index.ts";

interface FrameVector {
  name: string;
  type: number;
  direction: Direction;
  stream_id_hex: string;
  seq: number;
  payload_hex?: string;
  bytes_hex?: string;
  header_hex?: string;
  payload_repeat?: { byte_hex: string; count: number };
  decode_only?: boolean;
  expect_error?: string;
}

type HeadVector =
  | { name: string; kind: "request"; value: RequestHead; cbor_hex: string; decode_only?: boolean }
  | { name: string; kind: "response"; value: ResponseHead; cbor_hex: string; decode_only?: boolean }
  | { name: string; kind: "error"; value: ErrorPayload; cbor_hex: string; decode_only?: boolean };

const load = <T>(file: string): T[] =>
  JSON.parse(readFileSync(new URL(`../../../spec/vectors/${file}`, import.meta.url), "utf8"));

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function expectedFrame(vector: FrameVector): { payload: Uint8Array; bytes: Uint8Array } {
  if (vector.payload_repeat) {
    const { byte_hex, count } = vector.payload_repeat;
    const payload = new Uint8Array(count).fill(hex(byte_hex)[0]!);
    const bytes = new Uint8Array(14 + count);
    bytes.set(hex(vector.header_hex!));
    bytes.set(payload, 14);
    return { payload, bytes };
  }
  return { payload: hex(vector.payload_hex!), bytes: hex(vector.bytes_hex!) };
}

const frameVectors = load<FrameVector>("frames.json");
const acceptedVectors = frameVectors.filter((vector) => !vector.expect_error);

describe("frame vectors", () => {
  for (const vector of frameVectors) {
    it(vector.name, () => {
      const { payload, bytes } = expectedFrame(vector);
      if (vector.expect_error) {
        expect(() => decodeFrame(bytes)).toThrowError(
          expect.objectContaining({ code: vector.expect_error }),
        );
        return;
      }
      const frame = decodeFrame(bytes);
      expect(frame.type).toBe(vector.type);
      expect(frame.direction).toBe(vector.direction);
      expect(toHex(frame.streamId)).toBe(vector.stream_id_hex);
      expect(frame.seq).toBe(vector.seq);
      expect(Buffer.from(frame.payload).equals(payload)).toBe(true);
      if (vector.decode_only) return;
      expect(Buffer.from(encodeFrame(frame)).equals(bytes)).toBe(true);
    });
  }
});

describe("frame vectors through receiveFrame", () => {
  const roles: Role[] = ["bridge", "cli"];
  const ownDirection: Record<Role, Direction> = { bridge: "to_cli", cli: "to_bridge" };
  const knownTypes: number[] = Object.values(FrameType);

  for (const vector of acceptedVectors) {
    for (const role of roles) {
      it(`${vector.name} as ${role}`, () => {
        const { bytes } = expectedFrame(vector);
        const received = receiveFrame(bytes, role);
        const dropped =
          vector.direction === ownDirection[role] || !knownTypes.includes(vector.type);
        expect(received === undefined).toBe(dropped);
        if (received) expect(received.seq).toBe(vector.seq);
      });
    }
  }
});

describe("ACK and ERROR frame payloads", () => {
  for (const vector of acceptedVectors.filter((candidate) => candidate.type === FrameType.ACK)) {
    it(`${vector.name} decodes and re-encodes as a u32`, () => {
      const { payload } = expectedFrame(vector);
      expect(Buffer.from(encodeAck(decodeAck(payload))).equals(payload)).toBe(true);
    });
  }

  for (const vector of acceptedVectors.filter((candidate) => candidate.type === FrameType.ERROR)) {
    it(`${vector.name} decodes and re-encodes as an error payload`, () => {
      const { payload } = expectedFrame(vector);
      expect(Buffer.from(encodeErrorPayload(decodeErrorPayload(payload))).equals(payload)).toBe(
        true,
      );
    });
  }
});

describe("head vectors", () => {
  for (const vector of load<HeadVector>("heads.json")) {
    it(vector.name, () => {
      const cbor = hex(vector.cbor_hex);
      const decoded = decodeHead(vector, cbor);
      if (vector.decode_only) {
        expect(decoded).toMatchObject(pickKnownKeys(vector));
        return;
      }
      expect(decoded).toEqual(vector.value);
      expect(toHex(encodeHead(vector))).toBe(vector.cbor_hex);
    });
  }
});

function decodeHead(vector: HeadVector, cbor: Uint8Array) {
  switch (vector.kind) {
    case "request":
      return decodeRequestHead(cbor);
    case "response":
      return decodeResponseHead(cbor);
    case "error":
      return decodeErrorPayload(cbor);
  }
}

function encodeHead(vector: HeadVector): Uint8Array {
  switch (vector.kind) {
    case "request":
      return encodeRequestHead(vector.value);
    case "response":
      return encodeResponseHead(vector.value);
    case "error":
      return encodeErrorPayload(vector.value);
  }
}

const knownKeys: Record<HeadVector["kind"], string[]> = {
  request: ["method", "path", "query", "headers"],
  response: ["status", "headers"],
  error: ["code", "message"],
};

function pickKnownKeys(vector: HeadVector) {
  return Object.fromEntries(
    Object.entries(vector.value).filter(([key]) => knownKeys[vector.kind].includes(key)),
  );
}
