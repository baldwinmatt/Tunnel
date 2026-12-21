#!/usr/bin/env node
// Validates spec/vectors/*.json against the schema in spec/README.md without
// importing either codec, so a codec bug cannot hide a bad vector.
import { readFileSync } from "node:fs";

const vectorsDir = new URL("./vectors/", import.meta.url);
const HEADER_BYTES = 14;
const MAX_PAYLOAD_BYTES = 100 * 1024;
const FRAME_TYPES = [1, 2, 3, 4, 5, 6, 7, 8];
const DIRECTIONS = ["to_cli", "to_bridge"];
const HEAD_KINDS = ["request", "response", "error"];

const problems = [];
const fail = (file, name, message) => problems.push(`${file}: ${name}: ${message}`);

const isHex = (value) => typeof value === "string" && value.length % 2 === 0 && /^[0-9a-f]*$/.test(value);
const isU32 = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;

function load(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(new URL(file, vectorsDir), "utf8"));
  } catch (error) {
    problems.push(`${file}: cannot read or parse: ${error.message}`);
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    problems.push(`${file}: must be a non-empty array`);
    return [];
  }
  return parsed;
}

function checkUniqueNames(file, vectors) {
  const seen = new Set();
  for (const vector of vectors) {
    if (typeof vector.name !== "string" || vector.name === "") fail(file, "(unnamed)", "name must be a non-empty string");
    else if (seen.has(vector.name)) fail(file, vector.name, "duplicate name");
    seen.add(vector.name);
  }
}

function checkFrames(frames) {
  const file = "frames.json";
  checkUniqueNames(file, frames);
  const covered = new Set();
  const seqs = new Set();
  let sawEmpty = false;
  let sawMax = false;

  for (const frame of frames) {
    const { name } = frame;
    if (!Number.isInteger(frame.type) || frame.type < 0 || frame.type > 255) fail(file, name, "type must be a byte");
    if (!DIRECTIONS.includes(frame.direction)) fail(file, name, `direction must be one of ${DIRECTIONS}`);
    if (!isHex(frame.stream_id_hex) || frame.stream_id_hex.length !== 16) fail(file, name, "stream_id_hex must be 8 bytes of lowercase hex");
    if (!isU32(frame.seq)) fail(file, name, "seq must be a u32");

    let payloadLength;
    let bytesHead;
    let payloadHex;
    if (frame.payload_repeat) {
      const { byte_hex, count } = frame.payload_repeat;
      if (!isHex(byte_hex) || byte_hex.length !== 2 || !Number.isInteger(count) || count < 0) {
        fail(file, name, "payload_repeat needs a one-byte byte_hex and a count");
        continue;
      }
      if (!isHex(frame.header_hex) || frame.header_hex.length !== HEADER_BYTES * 2) fail(file, name, "header_hex must be the 14 header bytes");
      if ("payload_hex" in frame || "bytes_hex" in frame) fail(file, name, "repeat entries carry header_hex, not payload_hex or bytes_hex");
      payloadLength = count;
      bytesHead = frame.header_hex;
    } else {
      if (!isHex(frame.payload_hex) || !isHex(frame.bytes_hex)) {
        fail(file, name, "payload_hex and bytes_hex must be lowercase hex");
        continue;
      }
      payloadHex = frame.payload_hex;
      payloadLength = payloadHex.length / 2;
      bytesHead = frame.bytes_hex.slice(0, HEADER_BYTES * 2);
      if (frame.bytes_hex.slice(HEADER_BYTES * 2) !== payloadHex) fail(file, name, "bytes_hex does not end with payload_hex");
    }
    if (payloadLength > MAX_PAYLOAD_BYTES) fail(file, name, "payload exceeds the 100 KB cap");

    const expectedType = frame.type.toString(16).padStart(2, "0");
    if (bytesHead.slice(0, 2) !== expectedType) fail(file, name, "type byte disagrees with bytes");
    const flags = parseInt(bytesHead.slice(2, 4), 16);
    if ((flags & 1) !== (frame.direction === "to_bridge" ? 1 : 0)) fail(file, name, "direction bit disagrees with bytes");
    if (!frame.decode_only && flags !== (frame.direction === "to_bridge" ? 1 : 0)) fail(file, name, "re-encodable vectors must have reserved flag bits 0");
    if (bytesHead.slice(4, 20) !== frame.stream_id_hex) fail(file, name, "stream id disagrees with bytes");
    if (parseInt(bytesHead.slice(20, 28), 16) !== frame.seq) fail(file, name, "seq disagrees with bytes");

    covered.add(`${frame.type}/${frame.direction}`);
    seqs.add(frame.seq);
    if (payloadLength === 0) sawEmpty = true;
    if (payloadLength >= 100_000) sawMax = true;
  }

  for (const type of FRAME_TYPES) {
    for (const direction of DIRECTIONS) {
      if (!covered.has(`${type}/${direction}`)) fail(file, "(coverage)", `no vector for type ${type} ${direction}`);
    }
  }
  for (const seq of [0, 1, 2, 0xffff_ffff]) {
    if (!seqs.has(seq)) fail(file, "(coverage)", `no vector with seq ${seq}`);
  }
  if (!sawEmpty) fail(file, "(coverage)", "no empty-payload vector");
  if (!sawMax) fail(file, "(coverage)", "no vector with a payload of about 100 KB");
  if (!frames.some((frame) => frame.decode_only)) fail(file, "(coverage)", "no decode-only vector (reserved flag bits)");
  if (!frames.some((frame) => !FRAME_TYPES.includes(frame.type))) fail(file, "(coverage)", "no unknown-type vector");
}

// Independent CBOR reader and writer for the subset heads use, plus the
// scalar types an ignored unknown key may hold.
function readCbor(bytes) {
  let offset = 0;
  const take = (length) => {
    if (offset + length > bytes.length) throw new Error("truncated CBOR");
    return bytes.subarray(offset, (offset += length));
  };
  const argument = (additional) => {
    if (additional < 24) return additional;
    if (additional === 24) return take(1)[0];
    if (additional === 25) return take(2).readUInt16BE(0);
    if (additional === 26) return take(4).readUInt32BE(0);
    throw new Error("unsupported argument width");
  };
  const item = () => {
    const lead = take(1)[0];
    const major = lead >> 5;
    const additional = lead & 0x1f;
    if (major === 7) {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      throw new Error("unsupported simple value");
    }
    const value = argument(additional);
    if (major === 0) return value;
    if (major === 1) return -1 - value;
    if (major === 3) return new TextDecoder("utf-8", { fatal: true }).decode(take(value));
    if (major === 4) return Array.from({ length: value }, item);
    if (major === 5) {
      const map = {};
      for (let index = 0; index < value; index++) map[item()] = item();
      return map;
    }
    throw new Error(`unsupported major type ${major}`);
  };
  const value = item();
  if (offset !== bytes.length) throw new Error("trailing bytes");
  return value;
}

function writeCbor(value) {
  const head = (major, length) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length <= 0xff) return Buffer.from([(major << 5) | 24, length]);
    if (length <= 0xffff) return Buffer.from([(major << 5) | 25, length >> 8, length & 0xff]);
    const buffer = Buffer.alloc(5);
    buffer[0] = (major << 5) | 26;
    buffer.writeUInt32BE(length, 1);
    return buffer;
  };
  if (Number.isInteger(value) && value >= 0) return head(0, value);
  if (typeof value === "string") {
    const text = Buffer.from(value, "utf8");
    return Buffer.concat([head(3, text.length), text]);
  }
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(writeCbor)]);
  const entries = Object.entries(value);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, entry]) => [writeCbor(key), writeCbor(entry)])]);
}

const REQUIRED_KEYS = {
  request: ["method", "path", "headers"],
  response: ["status", "headers"],
  error: ["code"],
};

function checkHeads(heads) {
  const file = "heads.json";
  checkUniqueNames(file, heads);
  const features = new Set();

  for (const head of heads) {
    const { name } = head;
    if (!HEAD_KINDS.includes(head.kind)) {
      fail(file, name, `kind must be one of ${HEAD_KINDS}`);
      continue;
    }
    if (!isHex(head.cbor_hex)) {
      fail(file, name, "cbor_hex must be lowercase hex");
      continue;
    }
    for (const key of REQUIRED_KEYS[head.kind]) {
      if (!(key in head.value)) fail(file, name, `value is missing ${key}`);
    }

    let decoded;
    try {
      decoded = readCbor(Buffer.from(head.cbor_hex, "hex"));
    } catch (error) {
      fail(file, name, `cbor_hex does not parse: ${error.message}`);
      continue;
    }

    if (head.decode_only) {
      const known = Object.keys(head.value).filter((key) => key in decoded);
      if (known.length === 0 || known.some((key) => JSON.stringify(decoded[key]) !== JSON.stringify(head.value[key]))) {
        fail(file, name, "decode-only cbor_hex disagrees with value");
      }
      features.add("decode_only");
      continue;
    }
    if (writeCbor(head.value).toString("hex") !== head.cbor_hex) fail(file, name, "cbor_hex is not the canonical encoding of value (key order and shortest-form integers matter)");
    if (JSON.stringify(decoded) !== JSON.stringify(head.value)) fail(file, name, "cbor_hex decodes to something other than value");

    features.add(head.kind);
    if (head.kind === "request" && "query" in head.value) features.add("query");
    if (head.kind === "request" && !("query" in head.value)) features.add("no_query");
    if (head.value.headers?.length === 0) features.add("empty_headers");
    const names = (head.value.headers ?? []).map(([headerName]) => headerName);
    if (new Set(names).size < names.length) features.add("duplicate_headers");
    if (/[^\x00-\x7f]/.test(JSON.stringify(head.value))) features.add("non_ascii");
    if (head.kind === "error" && "message" in head.value) features.add("error_message");
  }

  for (const feature of ["request", "response", "error", "query", "no_query", "empty_headers", "duplicate_headers", "non_ascii", "decode_only", "error_message"]) {
    if (!features.has(feature)) fail(file, "(coverage)", `no vector exercising ${feature}`);
  }
}

checkFrames(load("frames.json"));
checkHeads(load("heads.json"));

if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("spec vectors OK");
