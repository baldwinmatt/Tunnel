// Publishes one GET to a running Tunnel over the real IoT Core topics, as the bridge would, and checks the
// Rust CLI's reply with the Node codec. Credentials come from AWS_* environment variables only.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { fromEnv } from "@aws-sdk/credential-provider-env";
import { FrameType, encodeFrame, encodeRequestHead } from "@tunnel/codec";
import { createMqttTransport } from "../lambdas/bridge/src/mqtt-transport.ts";
import { checkProbeResponse } from "./lib/probe-frames.ts";

const REPLY_TIMEOUT_MS = 20_000;

const { values } = parseArgs({
  options: {
    endpoint: { type: "string" },
    region: { type: "string" },
    name: { type: "string" },
    generation: { type: "string" },
    host: { type: "string" },
  },
});
const { endpoint, region, name, generation, host } = values;
if (!endpoint || !region || !name || !generation || !host) {
  console.error("usage: iot-probe.ts --endpoint --region --name --generation --host");
  process.exit(2);
}

const streamId = randomBytes(8);
const transport = await createMqttTransport({
  endpoint,
  region,
  credentials: fromEnv(),
  clientId: `br_probe_${randomBytes(4).toString("hex")}`,
});

const received: Uint8Array[] = [];
let sawEnd = false;
await transport.subscribe(`t/v1/${name}/s/${streamId.toString("hex")}`, {
  onMessage(payload) {
    received.push(payload);
    // A frame of type END ends the response; the header byte at offset 0 is the type.
    if (payload[0] === FrameType.END) sawEnd = true;
  },
  onLost() {},
});

const toCli = (type: number, seq: number, payload: Uint8Array = new Uint8Array()) =>
  encodeFrame({ type, direction: "to_cli", streamId, seq, payload });
const requestTopic = `t/v1/${name}/g/${generation}/req`;
await transport.publish(
  requestTopic,
  toCli(
    FrameType.REQ_HEAD,
    0,
    encodeRequestHead({
      method: "GET",
      path: "/echo",
      query: "probe=1",
      headers: [["host", host]],
    }),
  ),
);
await transport.publish(requestTopic, toCli(FrameType.END, 1));

const deadline = Date.now() + REPLY_TIMEOUT_MS;
while (!sawEnd && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
await transport.close();

const verdict = checkProbeResponse(received);
if (!verdict.ok) {
  console.log(`FAIL ${verdict.reason} (${received.length} frames received)`);
  process.exit(1);
}
console.log(
  `Rust CLI reply decoded by the Node codec: status ${verdict.status}, ${verdict.contentFrames} content frames, ${verdict.body.length} body bytes`,
);
process.exit(verdict.status === 200 ? 0 : 1);
