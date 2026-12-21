/**
 * The Node side of the shared-broker test; `tests/shared-broker/README.md`
 * describes the exchange. Exits 0 only if every frame it was owed arrived and
 * decoded as the vectors and the live stream say.
 *
 * Usage: node --experimental-transform-types shared-broker-peer.ts <bridge|cli> <port> <name> <frames.json>
 */
import {
  CodecError,
  FrameType,
  decodeFrame,
  decodeRequestHead,
  decodeResponseHead,
  encodeAck,
  encodeFrame,
  encodeRequestHead,
  encodeResponseHead,
  receiveFrame,
  type Direction,
  type Frame,
  type RequestHead,
  type ResponseHead,
  type Role,
} from "@tunnel/codec";
import { readFileSync } from "node:fs";
import mqtt from "mqtt";

const LIVE_STREAM_HEX = "5a5a5a5a5a5a5a5a";
const LIVE_STREAM = Buffer.from(LIVE_STREAM_HEX, "hex");
const RUST_BODY_LEN = 350_000;
const NODE_BODY_LEN = 2_500;
const DEADLINE_MS = 60_000;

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

const [roleArg, portArg, name, vectorsPath] = process.argv.slice(2);
if ((roleArg !== "bridge" && roleArg !== "cli") || !portArg || !name || !vectorsPath) {
  console.error("usage: shared-broker-peer <bridge|cli> <port> <name> <frames.json>");
  process.exit(2);
}
const role: Role = roleArg;
const peerRole: Role = role === "bridge" ? "cli" : "bridge";

const bodyPattern = (length: number) => Uint8Array.from({ length }, (_, i) => i % 251);

const nodeRequestHead: RequestHead = {
  method: "PUT",
  path: "/from-node/ünï",
  query: "n=1&z=%C3%A9",
  headers: [["x-peer", "node"]],
};
const nodeResponseHead: ResponseHead = { status: 201, headers: [["x-peer", "node"]] };
const rustRequestHead: RequestHead = {
  method: "POST",
  path: "/upload/ünï",
  query: "a=1&b=2",
  headers: [
    ["content-type", "application/octet-stream"],
    ["x-peer", "rust"],
  ],
};
const rustResponseHead: ResponseHead = { status: 200, headers: [["x-peer", "rust"]] };

const reqTopic = `t/v1/${name}/g/g1/req`;
const streamTopic = (streamHex: string) => `t/v1/${name}/s/${streamHex}`;
const controlTopic = (kind: string, from: Role) => `test/${name}/ctl/${kind}/${from}`;
const topicFor = (direction: Direction, streamHex: string) =>
  direction === "to_cli" ? reqTopic : streamTopic(streamHex);

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function frameBytes(vector: FrameVector): Uint8Array {
  if (vector.bytes_hex) return hex(vector.bytes_hex);
  const { byte_hex, count } = vector.payload_repeat!;
  const header = hex(vector.header_hex!);
  const bytes = new Uint8Array(header.length + count);
  bytes.set(header);
  bytes.fill(hex(byte_hex)[0]!, header.length);
  return bytes;
}

/** Vectors are told apart by their whole bytes: several differ only in payload. */
const frameKey = (bytes: Uint8Array) => toHex(bytes);

function checkGolden(vector: FrameVector, bytes: Uint8Array): void {
  const fail = (why: string) => {
    throw new Error(`${vector.name}: ${why}`);
  };
  if (vector.expect_error) {
    try {
      decodeFrame(bytes);
    } catch (error) {
      if (error instanceof CodecError && error.code === vector.expect_error) return;
      throw error;
    }
    return fail(`expected ${vector.expect_error}`);
  }
  const frame = decodeFrame(bytes);
  if (frame.type !== vector.type) fail("type differs");
  if (frame.direction !== vector.direction) fail("direction differs");
  if (toHex(frame.streamId) !== vector.stream_id_hex) fail("stream id differs");
  if (frame.seq !== vector.seq) fail("seq differs");
  const known = Object.values(FrameType).includes(vector.type as never);
  const received = receiveFrame(bytes, role);
  if (known && !received) fail("a known frame addressed to this role was dropped");
  if (!known && received) fail("an unknown type was not ignored");
  if (vector.payload_hex !== undefined && toHex(frame.payload) !== vector.payload_hex) {
    fail("payload differs");
  }
  if (!vector.decode_only && !Buffer.from(encodeFrame(frame)).equals(bytes)) {
    fail("re-encoded bytes differ");
  }
}

function sameHead(a: RequestHead | ResponseHead, b: RequestHead | ResponseHead): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const vectors: FrameVector[] = JSON.parse(readFileSync(vectorsPath, "utf8"));
const [sends, receives]: [Direction, Direction] =
  role === "bridge" ? ["to_cli", "to_bridge"] : ["to_bridge", "to_cli"];
const owed = new Map(
  vectors.filter((v) => v.direction === receives).map((v) => [frameKey(frameBytes(v)), v]),
);

const subscriptions = [`test/${name}/ctl/#`];
if (role === "cli") {
  subscriptions.push(reqTopic);
} else {
  subscriptions.push(streamTopic(LIVE_STREAM_HEX));
  for (const streamHex of new Set(
    vectors.filter((v) => v.direction === receives).map((v) => v.stream_id_hex),
  )) {
    subscriptions.push(streamTopic(streamHex));
  }
}

const client = await mqtt
  .connectAsync(`mqtt://127.0.0.1:${portArg}`, {
    clientId: `node-${role}-${name}`,
    reconnectPeriod: 0,
    connectTimeout: 5_000,
    keepalive: 10,
  })
  .catch((error: unknown) => fail(`cannot connect to the broker on port ${portArg}: ${error}`));

function fail(message: string): never {
  console.error(`node-peer (${role}) FAILED: ${message}`);
  process.exit(1);
}

client.on("error", (error) => fail(`broker connection failed: ${error.message}`));
client.on("close", () => fail("broker connection closed early"));
setTimeout(() => fail(`timed out with ${owed.size} golden frames still owed`), DEADLINE_MS).unref();

const publish = (topic: string, payload: Uint8Array) =>
  client.publishAsync(topic, Buffer.from(payload), { qos: 1 });

/** Publishes fired from the message handler, awaited before the peer says it is done. */
const background: Promise<unknown>[] = [];

let subscribed = false;
let peerReady = false;
let peerDone = false;
let liveComplete = false;
const liveFrames = new Map<number, Frame>();
let nextLiveSeq = 0;
const liveBody: Uint8Array[] = [];
let failure: Error | undefined;

function failIfBroken(): void {
  if (failure) fail(failure.message);
}

function acknowledge(seq: number): void {
  const direction: Direction = role === "bridge" ? "to_cli" : "to_bridge";
  const ack = encodeFrame({
    type: FrameType.ACK,
    direction,
    streamId: LIVE_STREAM,
    seq: 0,
    payload: encodeAck(seq),
  });
  background.push(publish(topicFor(direction, LIVE_STREAM_HEX), ack));
}

function absorbLiveFrame(frame: Frame): void {
  switch (frame.type) {
    case FrameType.REQ_HEAD:
      if (role !== "cli" || !sameHead(decodeRequestHead(frame.payload), rustRequestHead)) {
        throw new Error("request head differs");
      }
      return;
    case FrameType.RES_HEAD:
      if (role !== "bridge" || !sameHead(decodeResponseHead(frame.payload), rustResponseHead)) {
        throw new Error("response head differs");
      }
      return;
    case FrameType.DATA:
      liveBody.push(frame.payload);
      return;
    case FrameType.END: {
      const body = Buffer.concat(liveBody);
      if (!body.equals(bodyPattern(RUST_BODY_LEN))) {
        throw new Error(`live body differs (${body.length} bytes)`);
      }
      liveComplete = true;
      return;
    }
    default:
      throw new Error(`unexpected live frame type ${frame.type}`);
  }
}

function onLiveFrame(bytes: Uint8Array): void {
  const frame = decodeFrame(bytes);
  if (frame.type === FrameType.ACK) return;
  liveFrames.set(frame.seq, frame);
  for (let next = liveFrames.get(nextLiveSeq); next; next = liveFrames.get(nextLiveSeq)) {
    absorbLiveFrame(next);
    acknowledge(nextLiveSeq);
    nextLiveSeq += 1;
  }
}

client.on("message", (topic, payload) => {
  try {
    const bytes = new Uint8Array(payload);
    if (topic.startsWith("test/")) {
      if (topic.endsWith(`ready/${peerRole}`)) {
        if (!peerReady && subscribed)
          background.push(publish(controlTopic("ready", role), new Uint8Array()));
        peerReady = true;
      }
      if (topic.endsWith(`done/${peerRole}`)) peerDone = true;
      return;
    }
    if (toHex(bytes.subarray(2, 10)) === LIVE_STREAM_HEX) {
      onLiveFrame(bytes);
      return;
    }
    const vector = owed.get(frameKey(bytes));
    if (!vector) throw new Error(`unexpected frame ${toHex(bytes.subarray(0, 14))} on ${topic}`);
    owed.delete(frameKey(bytes));
    checkGolden(vector, bytes);
  } catch (error) {
    failure ??= error as Error;
  }
});

const startDelayMs = Number(process.env.SHARED_BROKER_START_DELAY_MS ?? 0);

for (const [index, filter] of subscriptions.entries()) {
  await client.subscribeAsync(filter, { qos: 1 });
  // The control subscription is first; pausing after it lets the peer's `ready` arrive
  // while the data subscriptions are still missing.
  if (index === 0 && startDelayMs > 0) await new Promise((r) => setTimeout(r, startDelayMs));
}
subscribed = true;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Announce only once subscribed, and at least once even if the peer's marker came first.
do {
  await publish(controlTopic("ready", role), new Uint8Array());
  if (!peerReady) await sleep(100);
} while (!peerReady);

for (const vector of vectors.filter((v) => v.direction === sends)) {
  await publish(topicFor(sends, vector.stream_id_hex), frameBytes(vector));
}

const nodeHead =
  role === "bridge"
    ? { type: FrameType.REQ_HEAD, payload: encodeRequestHead(nodeRequestHead) }
    : { type: FrameType.RES_HEAD, payload: encodeResponseHead(nodeResponseHead) };
const liveToSend: [number, Uint8Array][] = [
  [nodeHead.type, nodeHead.payload],
  [FrameType.DATA, bodyPattern(NODE_BODY_LEN)],
  [FrameType.END, new Uint8Array()],
];
for (const [seq, [type, payload]] of liveToSend.entries()) {
  const frame = { type, direction: sends, streamId: LIVE_STREAM, seq, payload };
  await publish(topicFor(sends, LIVE_STREAM_HEX), encodeFrame(frame));
}

while (owed.size > 0 || !liveComplete) {
  failIfBroken();
  await sleep(20);
}
failIfBroken();

await Promise.all(background);
await publish(controlTopic("done", role), new Uint8Array());
while (!peerDone) {
  failIfBroken();
  await sleep(20);
}

// A graceful end races late deliveries of the peer's repeated `ready` markers, which
// the client would still acknowledge on a closed socket; everything owed has arrived.
console.log(`node-peer (${role}) ok`);
process.exit(0);
