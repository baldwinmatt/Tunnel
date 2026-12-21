import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  decodeErrorPayload,
  decodeFrame,
  decodeRequestHead,
  decodeResponseHead,
  encodeErrorPayload,
  encodeFrame,
  encodeRequestHead,
  encodeResponseHead,
  type Direction,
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
}

interface HeadVector {
  name: string;
  kind: "request" | "response" | "error";
  value: any;
  cbor_hex: string;
  decode_only?: boolean;
}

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

describe("frame vectors", () => {
  for (const vector of load<FrameVector>("frames.json")) {
    it(vector.name, () => {
      const { payload, bytes } = expectedFrame(vector);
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

describe("head vectors", () => {
  for (const vector of load<HeadVector>("heads.json")) {
    it(vector.name, () => {
      const cbor = hex(vector.cbor_hex);
      const decode = {
        request: decodeRequestHead,
        response: decodeResponseHead,
        error: decodeErrorPayload,
      }[vector.kind];
      const decoded = decode(cbor);
      if (vector.decode_only) {
        expect(decoded).toMatchObject(pickKnownKeys(vector));
        return;
      }
      expect(decoded).toEqual(vector.value);
      const encode = {
        request: encodeRequestHead,
        response: encodeResponseHead,
        error: encodeErrorPayload,
      }[vector.kind] as (value: unknown) => Uint8Array;
      expect(toHex(encode(vector.value))).toBe(vector.cbor_hex);
    });
  }
});

const knownKeys = {
  request: ["method", "path", "query", "headers"],
  response: ["status", "headers"],
  error: ["code", "message"],
};

function pickKnownKeys(vector: HeadVector) {
  return Object.fromEntries(
    Object.entries(vector.value).filter(([key]) => knownKeys[vector.kind].includes(key)),
  );
}
